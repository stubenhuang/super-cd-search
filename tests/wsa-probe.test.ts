import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => ({
  mockSearchWsa: vi.fn(),
  mockRunYuanbaoAgent: vi.fn()
}))

vi.mock('../src/main/wsa/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/wsa/client')>()
  return { ...actual, searchWsa: m.mockSearchWsa }
})
vi.mock('../src/main/wsa/agent', () => ({ runYuanbaoAgent: m.mockRunYuanbaoAgent }))

import { probeWsaSites } from '../src/main/wsa/probe'
import { WsaClientError } from '../src/main/wsa/client'
import type { WsaHit } from '../src/main/wsa/client'
import type { WsaExtraction } from '../src/main/wsa/extract'
import { logger } from '../src/main/logger'

const hit = (url: string): WsaHit => ({
  title: 'Album', url, passage: null, content: null, site: null, date: null, score: null, coverUrl: null
})
const hits = [hit('https://shop.example.com/1'), hit('https://shop.example.com/2')]
const high: WsaExtraction = {
  found: true,
  items: [{
    name: 'Album', artist: 'Artist',
    details: { label: null, format: null, country: null, released: null, genre: null },
    priceMin: null, priceMax: null, currency: null,
    link: hits[0].url, coverUrl: null, evidenceIndex: 0, confidence: 0.9
  }]
}
const empty: WsaExtraction = { found: false, items: [] }
const llm = { enabled: false, apiBaseUrl: 'https://llm.example.com/v1', apiKey: 'secret-key', model: 'fake' } as const
const options = (sites: readonly string[], signal?: AbortSignal) => ({
  catalogNumber: 'UCCG-90530', keyword: 'Artist Album', sites, apiKey: 'sk-test', llm, signal
})

beforeEach(() => {
  vi.clearAllMocks()
  m.mockSearchWsa.mockResolvedValue(hits)
  m.mockRunYuanbaoAgent.mockResolvedValue({ extraction: high, hits })
})

describe('probeWsaSites', () => {
  it('tries sites in order and stops at the first high-confidence domain', async () => {
    m.mockSearchWsa.mockImplementation(async (_kw, _key, site: string) =>
      site === 'a.com' ? [] : hits
    )
    const result = await probeWsaSites(options(['a.com', 'b.com', 'c.com']))
    expect(result.status).toBe('found')
    if (result.status !== 'found') return
    expect(result.match.site).toBe('b.com')
    expect(result.match.attempts).toBe(2)
    expect(result.match.hits).toEqual(hits)
    expect(result.match.extraction).toEqual(high)
    expect(m.mockSearchWsa.mock.calls.map(call => call[2])).toEqual(['a.com', 'b.com'])
    for (const call of m.mockSearchWsa.mock.calls) {
      expect(call[2]).not.toContain('|')
    }
    expect(m.mockRunYuanbaoAgent).toHaveBeenCalledTimes(1)
    expect(m.mockRunYuanbaoAgent.mock.calls[0][5]).toBe('b.com')
    expect(m.mockRunYuanbaoAgent.mock.calls[0][7]).toEqual({ allowRefinements: false })
  })

  it('does not call the agent for a site with no hits', async () => {
    m.mockSearchWsa.mockResolvedValue([])
    const result = await probeWsaSites(options(['a.com']))
    expect(result).toEqual({ status: 'empty', attempts: 1 })
    expect(m.mockRunYuanbaoAgent).not.toHaveBeenCalled()
  })

  it('continues when the agent reports no high-confidence item', async () => {
    m.mockRunYuanbaoAgent.mockResolvedValue({ extraction: empty, hits })
    const result = await probeWsaSites(options(['a.com', 'b.com']))
    expect(result).toEqual({ status: 'empty', attempts: 2 })
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(2)
    expect(m.mockRunYuanbaoAgent).toHaveBeenCalledTimes(2)
  })

  it('continues when an item is below the fixed confidence threshold', async () => {
    m.mockRunYuanbaoAgent.mockResolvedValue({
      extraction: { found: true, items: [{ ...high.items[0], confidence: 0.5 }] },
      hits
    })
    const result = await probeWsaSites(options(['a.com', 'b.com']))
    expect(result).toEqual({ status: 'empty', attempts: 2 })
  })

  it.each(['InvalidParameter', 'UnauthorizedOperation', 'RequestLimitExceeded'])(
    'stops the loop immediately on %s', async code => {
      const error = new WsaClientError(`元宝搜索失败(${code})`, 'business', code)
      m.mockRunYuanbaoAgent.mockResolvedValue({ extraction: empty, hits })
      m.mockSearchWsa.mockImplementation(async (_kw, _key, site: string) => {
        if (site === 'b.com') throw error
        return hits
      })
      await expect(probeWsaSites(options(['a.com', 'b.com', 'c.com']))).rejects.toBe(error)
      expect(m.mockSearchWsa.mock.calls.map(call => call[2])).toEqual(['a.com', 'b.com'])
    }
  )

  it('stops the loop when the probe agent throws a classified error', async () => {
    const error = new WsaClientError('元宝搜索 Agent 的结构化结果无法解析', 'llm')
    m.mockRunYuanbaoAgent.mockRejectedValueOnce(error)
    await expect(probeWsaSites(options(['a.com', 'b.com']))).rejects.toBe(error)
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(1)
  })

  it('exhausts at most five sites', async () => {
    m.mockSearchWsa.mockResolvedValue([])
    const result = await probeWsaSites(options(['a.com', 'b.com', 'c.com', 'd.com', 'e.com']))
    expect(result).toEqual({ status: 'empty', attempts: 5 })
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(5)
  })

  it('falls back to one full-web search when the site list is empty', async () => {
    const result = await probeWsaSites(options([]))
    expect(result.status).toBe('found')
    if (result.status !== 'found') return
    expect(result.match.site).toBeUndefined()
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(1)
    expect(m.mockSearchWsa.mock.calls[0][2]).toBeUndefined()
    expect(m.mockRunYuanbaoAgent.mock.calls[0][5]).toBeUndefined()
  })

  it('aborts before the first attempt', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(probeWsaSites(options(['a.com', 'b.com'], controller.signal)))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(m.mockSearchWsa).not.toHaveBeenCalled()
  })

  it('aborts in the middle of the loop without trying the next site', async () => {
    const controller = new AbortController()
    m.mockSearchWsa.mockImplementation(async () => {
      controller.abort()
      return []
    })
    await expect(probeWsaSites(options(['a.com', 'b.com'], controller.signal)))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(1)
  })

  it('logs only structural metadata (never credentials)', async () => {
    const debug = vi.spyOn(logger, 'debug')
    await probeWsaSites(options(['a.com']))
    for (const call of debug.mock.calls) {
      expect(JSON.stringify(call[2])).not.toContain('sk-test')
      expect(JSON.stringify(call[2])).not.toContain('secret-key')
    }
    expect(debug.mock.calls.some(call => call[1] === 'site attempt start' &&
      (call[2] as { attempt: number }).attempt === 1)).toBe(true)
    debug.mockRestore()
  })
})

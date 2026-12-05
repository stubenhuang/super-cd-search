import { describe, it, expect, vi, beforeEach } from 'vitest'

const {
  mockSearchWsa,
  mockRunYuanbaoAgent,
  mockExtractionToQueryResult,
  mockWsaItemsToRawItems,
  mockGetSetting
} = vi.hoisted(() => ({
  mockSearchWsa: vi.fn(),
  mockRunYuanbaoAgent: vi.fn(),
  mockExtractionToQueryResult: vi.fn(),
  mockWsaItemsToRawItems: vi.fn(),
  mockGetSetting: vi.fn()
}))

vi.mock('../src/main/wsa/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/wsa/client')>()
  return { ...actual, searchWsa: mockSearchWsa }
})
vi.mock('../src/main/wsa/agent', () => ({ runYuanbaoAgent: mockRunYuanbaoAgent }))
vi.mock('../src/main/wsa/extract', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/wsa/extract')>()
  return {
    ...actual,
    extractionToQueryResult: mockExtractionToQueryResult,
    wsaItemsToRawItems: mockWsaItemsToRawItems
  }
})
vi.mock('../src/main/settings', () => ({ getSetting: mockGetSetting }))

import { queryYuanbao } from '../src/main/queries/yuanbao'
import { WsaClientError } from '../src/main/wsa/client'
import type { WsaExtraction, WsaItem } from '../src/main/wsa/extract'
import { DEFAULT_WSA_SITES } from '../src/shared/wsa'
import { clearAllCaches, getCachedQueryResult } from '../src/main/queries/cache'

const sites = ['kojimarokuon.com', 'www.hmv.co.jp', 'tower.jp']
const wsa = { apiKey: 'sk-test', sites: sites.join('\n') }
const keyword = 'Artist Album'
const llm = {
  enabled: false,
  apiBaseUrl: 'https://llm.example.com/v1',
  apiKey: 'secret-key',
  model: 'hy4-flash'
}
const hit = (url: string) => ({
  title: 'Album', url, passage: null, content: null, site: null, date: null, score: null, coverUrl: null
})
const hits = [hit('https://shop.example.com/1'), hit('https://shop.example.com/2'), hit('https://shop.example.com/3')]
const item = (evidenceIndex: number, confidence: number): WsaItem => ({
  name: 'Album',
  artist: 'Artist',
  details: { label: null, format: null, country: null, released: null, genre: null },
  priceMin: null,
  priceMax: null,
  currency: null,
  link: hits[evidenceIndex].url,
  coverUrl: null,
  evidenceIndex,
  confidence
})
const extraction: WsaExtraction = { found: true, items: [item(0, 0.95), item(2, 0.8)] }
const noItems: WsaExtraction = { found: false, items: [] }
const rawItems = [
  { title: 'Album', url: hits[0].url, confidence: 0.95 },
  { title: 'Album', url: hits[2].url, confidence: 0.8 }
]
const found = {
  platform: 'yuanbao' as const,
  name: 'Album',
  artist: 'Artist',
  priceMin: 10,
  priceMax: 20,
  coverUrl: null,
  link: hits[0].url,
  status: 'found' as const
}

beforeEach(() => {
  vi.clearAllMocks()
  clearAllCaches()
  mockGetSetting.mockImplementation((key: string) => key === 'wsa' ? wsa : key === 'llm' ? llm : undefined)
  mockSearchWsa.mockResolvedValue(hits)
  mockRunYuanbaoAgent.mockResolvedValue({ extraction, hits })
  mockExtractionToQueryResult.mockImplementation(async (value: WsaExtraction | null) =>
    value?.found ? found : { platform: 'yuanbao', status: 'not_found' }
  )
  mockWsaItemsToRawItems.mockReturnValue(rawItems)
})

describe('queryYuanbao', () => {
  it('probes the first domain, then runs a final agent on the same seed', async () => {
    const controller = new AbortController()
    const result = await queryYuanbao('UCCG-90530', keyword, controller.signal)

    expect(mockSearchWsa).toHaveBeenCalledTimes(1)
    expect(mockSearchWsa).toHaveBeenCalledWith(keyword, 'sk-test', sites[0], controller.signal)
    expect(mockRunYuanbaoAgent).toHaveBeenCalledTimes(2)
    expect(mockRunYuanbaoAgent.mock.calls[0]).toEqual([
      'UCCG-90530', keyword, hits, llm, 'sk-test', sites[0], controller.signal, { allowRefinements: false }
    ])
    expect(mockRunYuanbaoAgent.mock.calls[1]).toEqual([
      'UCCG-90530', keyword, hits, llm, 'sk-test', sites[0], controller.signal
    ])
    expect(mockExtractionToQueryResult).toHaveBeenCalledWith(extraction)
    expect(mockWsaItemsToRawItems).toHaveBeenCalledWith([
      { item: extraction.items[0], hit: hits[0] },
      { item: extraction.items[1], hit: hits[2] }
    ])
    expect(result).toMatchObject({ platform: 'yuanbao', status: 'found', name: 'Album' })
    expect(result.rawItems).toEqual(rawItems)
  })

  it('stops at the first high-confidence domain without probing the rest', async () => {
    mockSearchWsa.mockImplementation(async (_kw, _key, site: string) =>
      site === sites[0] ? [] : hits
    )
    const result = await queryYuanbao('UCCG-90530', keyword)
    expect(result.status).toBe('found')
    expect(mockSearchWsa.mock.calls.map(call => call[2])).toEqual([sites[0], sites[1]])
    expect(mockRunYuanbaoAgent.mock.calls[0][5]).toBe(sites[1])
    expect(mockRunYuanbaoAgent.mock.calls[1][5]).toBe(sites[1])
  })

  it('reuses the probe conclusion when the final agent finds nothing', async () => {
    mockRunYuanbaoAgent
      .mockResolvedValueOnce({ extraction, hits })
      .mockResolvedValueOnce({ extraction: noItems, hits })
    const result = await queryYuanbao('UCCG-90530', keyword)
    expect(result.status).toBe('found')
    expect(mockExtractionToQueryResult).toHaveBeenCalledWith(extraction)
    expect(mockWsaItemsToRawItems).toHaveBeenCalledTimes(1)
    expect(mockSearchWsa).toHaveBeenCalledTimes(1)
  })

  it('short-circuits without a WSA key or without the LLM connection fields', async () => {
    mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : undefined)
    await expect(queryYuanbao('UCCG-90530', keyword)).resolves.toMatchObject({ status: 'error', error: expect.stringContaining('服务 API Key') })
    expect(mockSearchWsa).not.toHaveBeenCalled()
    expect(mockRunYuanbaoAgent).not.toHaveBeenCalled()

    clearAllCaches()
    mockGetSetting.mockImplementation((key: string) => key === 'wsa' ? wsa : undefined)
    await expect(queryYuanbao('UCCG-90530', keyword)).resolves.toMatchObject({ status: 'error', error: expect.stringContaining('LLM 配置') })
    expect(mockSearchWsa).not.toHaveBeenCalled()
    expect(mockRunYuanbaoAgent).not.toHaveBeenCalled()
  })

  it('does not require llm.enabled (the smart-generation switch)', async () => {
    const result = await queryYuanbao('UCCG-90530', keyword)
    expect(result.status).toBe('found')
    expect(mockRunYuanbaoAgent).toHaveBeenCalledTimes(2)
  })

  it('is a pure not_found when every domain has no hits', async () => {
    mockSearchWsa.mockResolvedValue([])
    const result = await queryYuanbao('UCCG-90530', keyword)
    expect(result.status).toBe('not_found')
    expect(result.rawItems).toBeUndefined()
    expect(mockSearchWsa).toHaveBeenCalledTimes(sites.length)
    expect(mockRunYuanbaoAgent).not.toHaveBeenCalled()
    expect(mockWsaItemsToRawItems).not.toHaveBeenCalled()
  })

  it('is a pure not_found when no domain yields high-confidence items', async () => {
    mockRunYuanbaoAgent.mockResolvedValue({ extraction: noItems, hits })
    const result = await queryYuanbao('UCCG-90530', keyword)
    expect(result.status).toBe('not_found')
    expect(result.rawItems).toBeUndefined()
    expect(mockSearchWsa).toHaveBeenCalledTimes(sites.length)
    expect(mockRunYuanbaoAgent).toHaveBeenCalledTimes(sites.length)
    expect(mockWsaItemsToRawItems).not.toHaveBeenCalled()
  })

  it('stops the loop immediately on a classified site error', async () => {
    mockSearchWsa.mockRejectedValue(new WsaClientError('元宝搜索参数不合法：单域名 Site 仍报错', 'business', 'InvalidParameter'))
    const first = await queryYuanbao('UCCG-90530', keyword)
    expect(first).toMatchObject({ status: 'error', error: expect.stringContaining('单域名 Site 仍报错') })
    expect(mockSearchWsa).toHaveBeenCalledTimes(1)
    expect(mockRunYuanbaoAgent).not.toHaveBeenCalled()
    expect(getCachedQueryResult('yuanbao', 'UCCG-90530', 'wsa-v7')).toBeNull()
  })

  it('surfaces final-agent failures as error results', async () => {
    mockRunYuanbaoAgent
      .mockResolvedValueOnce({ extraction, hits })
      .mockRejectedValueOnce(new WsaClientError('元宝搜索 Agent 的结构化结果无法解析，请检查模型配置或稍后重试', 'llm'))
    await expect(queryYuanbao('UCCG-90530', keyword)).resolves.toMatchObject({ status: 'error', error: expect.stringContaining('无法解析') })
    await queryYuanbao('UCCG-90530', keyword)
    expect(mockSearchWsa).toHaveBeenCalledTimes(2)
  })

  it('reuses a cached found result without calling the paid services again', async () => {
    await queryYuanbao('UCCG-90530', keyword)
    const second = await queryYuanbao('UCCG-90530', keyword)
    expect(second.status).toBe('found')
    expect(mockSearchWsa).toHaveBeenCalledTimes(1)
    expect(mockRunYuanbaoAgent).toHaveBeenCalledTimes(2)
  })

  it('keys the cache by catalog number, same as the other keyword source', async () => {
    await queryYuanbao('UCCG-90530', keyword)
    const second = await queryYuanbao('UCCG-90530', 'Another Keyword')
    expect(second.status).toBe('found')
    expect(mockSearchWsa).toHaveBeenCalledTimes(1)
    expect(mockSearchWsa).toHaveBeenCalledWith(keyword, 'sk-test', sites[0], undefined)
  })

  it('isolates the probe results from the previous cache namespaces', async () => {
    await queryYuanbao('UCCG-90530', keyword)
    expect(getCachedQueryResult('yuanbao', 'UCCG-90530', 'wsa-v7')).toMatchObject({ status: 'found' })
    expect(getCachedQueryResult('yuanbao', 'UCCG-90530', 'wsa-v6')).toBeNull()
    expect(getCachedQueryResult('yuanbao', 'UCCG-90530', 'wsa-v5')).toBeNull()
  })

  it('falls back to the default five sites for a legacy config without sites', async () => {
    mockGetSetting.mockImplementation((key: string) => key === 'wsa' ? { apiKey: 'sk-test' } : key === 'llm' ? llm : undefined)
    await queryYuanbao('UCCG-90530', keyword)
    expect(mockSearchWsa.mock.calls[0][2]).toBe(DEFAULT_WSA_SITES[0])
    expect(mockRunYuanbaoAgent.mock.calls[0][5]).toBe(DEFAULT_WSA_SITES[0])
  })

  it('restores full-web search when the site list is cleared', async () => {
    mockGetSetting.mockImplementation((key: string) => key === 'wsa' ? { apiKey: 'sk-test', sites: '' } : key === 'llm' ? llm : undefined)
    await queryYuanbao('UCCG-90530', keyword)
    expect(mockSearchWsa).toHaveBeenCalledWith(keyword, 'sk-test', undefined, undefined)
    expect(mockRunYuanbaoAgent.mock.calls[0][5]).toBeUndefined()
    expect(mockRunYuanbaoAgent.mock.calls[1][5]).toBeUndefined()
  })

  it('preserves cancellation before any request', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(queryYuanbao('UCCG-90530', keyword, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mockSearchWsa).not.toHaveBeenCalled()
    expect(mockRunYuanbaoAgent).not.toHaveBeenCalled()
  })
})

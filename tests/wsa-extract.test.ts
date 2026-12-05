import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockGetSetting, mockConvert } = vi.hoisted(() => ({
  mockGetSetting: vi.fn(),
  mockConvert: vi.fn()
}))
vi.mock('../src/main/settings', () => ({ getSetting: mockGetSetting }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mockConvert }))

import {
  buildYuanbaoExtractPrompt,
  parseYuanbaoExtractResponse,
  extractYuanbao,
  extractionToQueryResult,
  wsaHitsToRawItems,
  type WsaExtraction
} from '../src/main/wsa/extract'
import type { WsaHit } from '../src/main/wsa/client'
import { PLATFORM_TABLE_FIELDS } from '../src/shared/feishu'
import { DETAIL_KEYS } from '../src/shared/details'

const hit = (overrides: Partial<WsaHit> = {}): WsaHit => ({
  title: 'Album page',
  url: 'https://shop.example.com/item/1',
  passage: 'a passage',
  content: 'long content',
  site: 'Shop',
  date: '2025/01/01',
  score: 0.9,
  coverUrl: 'https://shop.example.com/cover.jpg',
  ...overrides
})

const answer = (extra: Record<string, unknown> = {}) => JSON.stringify({
  found: true,
  name: 'Album',
  artist: 'Artist',
  details: { label: 'Label', format: 'CD, Album', country: 'Japan', released: '2025-01-01', genre: 'Jazz' },
  priceMin: 1000,
  priceMax: 3000,
  currency: 'JPY',
  link: 'https://shop.example.com/item/1',
  coverUrl: 'https://shop.example.com/cover.jpg',
  evidenceIndex: 0,
  ...extra
})

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  mockConvert.mockImplementation(async (amount: number, currency: string) =>
    currency === 'JPY' ? amount * 0.0067 : amount
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('buildYuanbaoExtractPrompt', () => {
  it('embeds the keyword, the catalog hint and the evidence without any credential', () => {
    const messages = buildYuanbaoExtractPrompt('UCCG-90530', 'Artist Album', [hit()])
    expect(messages).toHaveLength(2)
    const prompt = messages[1].content
    expect(prompt).toContain('UCCG-90530')
    expect(prompt).toContain('Artist Album')
    expect(prompt).toContain('https://shop.example.com/item/1')
    expect(prompt).toContain('evidenceIndex')
    expect(prompt).not.toContain('Bearer')
  })

  it('treats the catalog number as a hint, not an evidence requirement', () => {
    const prompt = buildYuanbaoExtractPrompt('UCCG-90530', 'Artist Album', [hit()])[1].content
    expect(prompt).not.toContain('matching the catalog number')
    expect(prompt).toContain('never require the catalog number')
    expect(prompt).toContain('secondary disambiguation hint')
  })
})

describe('parseYuanbaoExtractResponse', () => {
  const hits = [hit(), hit({ url: 'https://other.example.com/item/2', coverUrl: null })]

  it('parses a plain JSON object, fenced JSON and surrounding prose', () => {
    for (const content of [answer(), `\`\`\`json\n${answer()}\n\`\`\``, `Here is the answer: ${answer()} done`]) {
      const result = parseYuanbaoExtractResponse(content, hits)
      expect(result?.found).toBe(true)
      expect(result?.name).toBe('Album')
      expect(result?.details.label).toBe('Label')
    }
  })

  it('returns null for garbage and an empty answer for found=false', () => {
    expect(parseYuanbaoExtractResponse('not json at all', hits)).toBeNull()
    expect(parseYuanbaoExtractResponse('[]', hits)).toBeNull()
    const none = parseYuanbaoExtractResponse(answer({ found: false, name: 'Album' }), hits)
    expect(none).toMatchObject({ found: false, name: null, currency: null, priceMin: null })
  })

  it('whitelists fields, clips strings and rejects invalid prices/currencies', () => {
    const result = parseYuanbaoExtractResponse(answer({
      name: 'x'.repeat(500),
      unexpected: 'ignored',
      priceMin: -10,
      priceMax: '3000',
      currency: 'HKD',
      details: { label: 'L', bogus: 'ignored', released: '2025' }
    }), hits)
    expect(result?.name).toHaveLength(300)
    expect(result?.details.label).toBe('L')
    expect(result?.details.released).toBe('2025')
    expect(Object.keys(result?.details ?? {})).toEqual([...DETAIL_KEYS])
    expect(result?.currency).toBeNull()
    expect(result?.priceMin).toBeNull()
    expect(result?.priceMax).toBeNull()
  })

  it('keeps only positive numeric prices for a supported currency', () => {
    const result = parseYuanbaoExtractResponse(answer({ priceMin: 1000, priceMax: 3000, currency: 'jpy' }), hits)
    expect(result?.currency).toBe('JPY')
    expect(result?.priceMin).toBe(1000)
    expect(result?.priceMax).toBe(3000)
  })

  it('constrains link and coverUrl to safe evidence URLs', () => {
    const result = parseYuanbaoExtractResponse(answer({
      link: 'https://attacker.example/phishing',
      coverUrl: 'http://127.0.0.1/private.png',
      evidenceIndex: 99
    }), hits)
    expect(result?.evidenceIndex).toBeNull()
    expect(result?.link).toBe(hits[0].url)
    expect(result?.coverUrl).toBe(hits[0].coverUrl)

    const upgraded = parseYuanbaoExtractResponse(answer({ coverUrl: 'http://cdn.example.com/cover.jpg' }), hits)
    expect(upgraded?.coverUrl).toBe('https://cdn.example.com/cover.jpg')
  })

  it('falls back to the evidence page named by evidenceIndex', () => {
    const result = parseYuanbaoExtractResponse(answer({ link: null, evidenceIndex: 1 }), hits)
    expect(result?.link).toBe('https://other.example.com/item/2')
  })
})

describe('wsaHitsToRawItems', () => {
  it('produces flat scalar rows whose keys match the platform columns', () => {
    const rows = wsaHitsToRawItems([hit()])
    expect(Object.keys(rows[0])).toEqual([...PLATFORM_TABLE_FIELDS.yuanbao])
    for (const value of Object.values(rows[0])) {
      expect(['string', 'number', 'boolean']).toContain(typeof value)
    }
    expect(rows[0].url).toBe('https://shop.example.com/item/1')
    expect(rows[0]).not.toHaveProperty('content')
  })
})

describe('extractionToQueryResult', () => {
  const extraction: WsaExtraction = {
    found: true,
    name: 'Album',
    artist: 'Artist',
    details: { label: 'L', format: null, country: null, released: null, genre: null },
    priceMin: 1000,
    priceMax: 3000,
    currency: 'JPY',
    link: 'https://shop.example.com/item/1',
    coverUrl: 'https://shop.example.com/cover.jpg',
    evidenceIndex: 0
  }

  it('converts the original-currency price range into USD', async () => {
    const result = await extractionToQueryResult(extraction)
    expect(result).toMatchObject({
      platform: 'yuanbao',
      status: 'found',
      name: 'Album',
      artist: 'Artist',
      priceMin: 6.7,
      priceMax: 20.1
    })
    expect(result.details?.label).toBe('L')
    expect(mockConvert).toHaveBeenCalledTimes(2)
  })

  it('keeps a found result with text fields when no price can be converted', async () => {
    const result = await extractionToQueryResult({ ...extraction, currency: null, priceMin: null, priceMax: null })
    expect(result.status).toBe('found')
    expect(result.name).toBe('Album')
    expect(result.priceMin).toBeNull()
    expect(result.priceMax).toBeNull()
    expect(mockConvert).not.toHaveBeenCalled()
  })

  it('returns not_found for a missing or negative extraction', async () => {
    await expect(extractionToQueryResult(null)).resolves.toMatchObject({ platform: 'yuanbao', status: 'not_found' })
    await expect(extractionToQueryResult({ ...extraction, found: false })).resolves.toMatchObject({ status: 'not_found' })
  })
})

describe('extractYuanbao', () => {
  const llm = {
    enabled: false,
    apiBaseUrl: 'https://llm.example.com/v1',
    apiKey: 'secret-key',
    model: 'hy4-flash'
  }
  const okLlm = (content: string) => new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200 }
  )

  it('calls the LLM with JSON mode and no_think even when llm.enabled is false', async () => {
    mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : undefined)
    fetchMock.mockResolvedValue(okLlm(answer()))

    const result = await extractYuanbao('UCCG-90530', 'Artist Album', [hit()])

    expect(result?.found).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(body.reasoning_effort).toBe('no_think')
    expect(body.max_tokens).toBeUndefined()
    expect(body.temperature).toBe(0)
  })

  it('reports missing LLM config and LLM failures instead of faking not_found', async () => {
    mockGetSetting.mockReturnValue(undefined)
    await expect(extractYuanbao('UCCG-90530', 'Artist Album', [hit()])).rejects.toMatchObject({ kind: 'missing_llm' })
    expect(fetchMock).not.toHaveBeenCalled()

    mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : undefined)
    fetchMock.mockResolvedValueOnce(new Response('server error', { status: 500 }))
    await expect(extractYuanbao('UCCG-90530', 'Artist Album', [hit()])).rejects.toMatchObject({ kind: 'llm' })

    fetchMock.mockResolvedValueOnce(okLlm('plain prose, not json'))
    await expect(extractYuanbao('UCCG-90530', 'Artist Album', [hit()])).rejects.toThrow('无法解析')
  })

  it('preserves cancellation before the request', async () => {
    mockGetSetting.mockImplementation((key: string) => key === 'llm' ? llm : undefined)
    const controller = new AbortController()
    controller.abort()
    await expect(extractYuanbao('UCCG-90530', 'Artist Album', [hit()], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

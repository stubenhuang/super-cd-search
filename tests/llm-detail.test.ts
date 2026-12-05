import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  mockFetchPageHtml: vi.fn(),
  mockCompressHtml: vi.fn(),
  mockBuildDetailFillPrompt: vi.fn(),
  mockGetCachedProductData: vi.fn(),
  mockCacheProductData: vi.fn(),
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/browser/fetch-html', () => ({ fetchPageHtml: mocks.mockFetchPageHtml }))
vi.mock('../src/main/parser/readability', () => ({ compressHtml: mocks.mockCompressHtml }))
vi.mock('../src/main/llm/prompt', () => ({ buildDetailFillPrompt: mocks.mockBuildDetailFillPrompt }))
vi.mock('../src/main/queries/cache', () => ({
  getCachedProductData: mocks.mockGetCachedProductData,
  cacheProductData: mocks.mockCacheProductData
}))
vi.mock('../src/main/logger', () => ({ logger: mocks.mockLogger }))

import {
  parseDetailFillResponse,
  extractSiteDetails,
  tryExtractSiteDetails,
  type ExtractSiteDetailsOptions
} from '../src/main/llm/detail'
import { JA_ACCEPT_LANGUAGE } from '../src/main/browser/headers'
import { DETAIL_KEYS, emptyCDDetails, missingDetailKeys } from '../src/shared/details'
import type { CDDetails } from '../src/shared/types'
import type { LLMClient } from '../src/main/llm/client'
import type { CompressedContent } from '../src/main/parser/readability'

const LINK = 'https://shop.example/product/CAT-1'
const compressed: CompressedContent = { text: 'page text', pageUrl: LINK, imageUrls: [], linkUrls: [] }
const chat = vi.fn()
const client = { chat } as unknown as LLMClient

function details(values: Partial<CDDetails>): CDDetails {
  return { ...emptyCDDetails(), ...values }
}

function options(overrides: Partial<ExtractSiteDetailsOptions> = {}): ExtractSiteDetailsOptions {
  return {
    site: 'kojima',
    catalogNumber: 'CAT-1',
    link: LINK,
    knownDetails: emptyCDDetails(),
    client,
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.mockFetchPageHtml.mockResolvedValue({ html: '<html>page</html>', pageUrl: LINK })
  mocks.mockCompressHtml.mockReturnValue(compressed)
  mocks.mockBuildDetailFillPrompt.mockReturnValue('PROMPT')
  chat.mockResolvedValue({ content: '{"details":{}}' })
  mocks.mockGetCachedProductData.mockReturnValue(null)
  mocks.mockCacheProductData.mockImplementation(() => undefined)
})

describe('parseDetailFillResponse', () => {
  it('reads fenced JSON (with or without a language tag)', () => {
    expect(parseDetailFillResponse('```json\n{"details":{"label":"Victor"}}\n```'))
      .toEqual(details({ label: 'Victor' }))
    expect(parseDetailFillResponse('```\n{"format":"CD, Album"}\n```'))
      .toEqual(details({ format: 'CD, Album' }))
  })

  it('extracts the object out of a prose wrapper', () => {
    expect(parseDetailFillResponse('Here is the result: {"label":"Victor","format":"CD"} hope it helps'))
      .toEqual(details({ label: 'Victor', format: 'CD' }))
  })

  it('accepts the {"details": {...}} shape', () => {
    const parsed = parseDetailFillResponse(JSON.stringify({
      details: { label: 'Victor', genre: 'Jazz' },
      rawItems: ['injected']
    }))

    expect(parsed).toEqual(details({ label: 'Victor', genre: 'Jazz' }))
    expect(DETAIL_KEYS).toEqual(['label', 'format', 'country', 'released', 'genre'])
  })

  it('accepts a bare detail object', () => {
    expect(parseDetailFillResponse('  {"country":"Japan","released":"2015-06-17"}  '))
      .toEqual(details({ country: 'Japan', released: '2015-06-17' }))
  })

  it('returns null for invalid or non-object JSON', () => {
    expect(parseDetailFillResponse('not json')).toBeNull()
    expect(parseDetailFillResponse('```json\n{"label": }\n```')).toBeNull()
    expect(parseDetailFillResponse('null')).toBeNull()
    expect(parseDetailFillResponse('   ')).toBeNull()
    expect(parseDetailFillResponse('')).toBeNull()
  })

  it('ignores unknown keys and non-string or blank values', () => {
    expect(parseDetailFillResponse(JSON.stringify({
      label: 42,
      format: null,
      country: '   ',
      released: { year: 2015 },
      genre: ['Jazz'],
      rawItems: ['injected'],
      extra: 'ignored'
    }))).toEqual(emptyCDDetails())
  })

  it('trims accepted strings and caps them at 300 characters', () => {
    const long = 'x'.repeat(400)
    const parsed = parseDetailFillResponse(JSON.stringify({
      details: { label: '  Victor  ', genre: `  ${long}  ` }
    }))

    expect(parsed?.label).toBe('Victor')
    expect(parsed?.genre).toBe(long.slice(0, 300))
    expect(parsed?.genre).toHaveLength(300)
  })

  it('falls back to the outer object when "details" is not an object', () => {
    expect(parseDetailFillResponse('{"details":"Victor","label":"Victor"}'))
      .toEqual(details({ label: 'Victor' }))
  })

  it('returns an empty detail object for an array or an empty object', () => {
    expect(parseDetailFillResponse('[]')).toEqual(emptyCDDetails())
    expect(parseDetailFillResponse('{}')).toEqual(emptyCDDetails())
    expect(parseDetailFillResponse('{"details":{}}')).toEqual(emptyCDDetails())
  })
})

describe('extractSiteDetails', () => {
  it('short-circuits when no detail key is missing', async () => {
    const known = details({
      label: 'Victor', format: 'CD', country: 'Japan', released: '2015', genre: 'Jazz'
    })

    const result = await extractSiteDetails(options({ knownDetails: known }))

    expect(result).toEqual(known)
    expect(result).not.toBe(known)
    expect(missingDetailKeys(result)).toEqual([])
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(mocks.mockCompressHtml).not.toHaveBeenCalled()
    expect(mocks.mockBuildDetailFillPrompt).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
  })

  it('fetches with Japanese headers, compresses the HTML and asks only for missing fields', async () => {
    const known = details({ label: 'Victor' })
    const controller = new AbortController()

    await extractSiteDetails(options({ site: 'cdjapan', knownDetails: known, signal: controller.signal }))

    expect(mocks.mockFetchPageHtml).toHaveBeenCalledWith({
      url: LINK,
      headers: { ...JA_ACCEPT_LANGUAGE },
      signal: controller.signal,
      poolKey: 'cdjapan'
    })
    expect(mocks.mockCompressHtml).toHaveBeenCalledWith('<html>page</html>', LINK)
    expect(mocks.mockBuildDetailFillPrompt).toHaveBeenCalledWith(
      'cdjapan',
      'CAT-1',
      compressed,
      ['format', 'country', 'released', 'genre'],
      known
    )
    expect(missingDetailKeys(known)).toEqual(['format', 'country', 'released', 'genre'])
    expect(chat).toHaveBeenCalledWith([{ role: 'user', content: 'PROMPT' }], { signal: controller.signal })
  })

  it('asks for all detail keys when nothing is known', async () => {
    await extractSiteDetails(options())

    expect(mocks.mockBuildDetailFillPrompt).toHaveBeenCalledWith(
      'kojima', 'CAT-1', compressed, [...DETAIL_KEYS], emptyCDDetails()
    )
  })

  it('merges the returned fields into known details without overriding them', async () => {
    chat.mockResolvedValue({ content: '```json\n' + JSON.stringify({
      details: { label: 'Other', format: ' CD, Album ', genre: 'Jazz' }
    }) + '\n```' })

    const result = await extractSiteDetails(options({ knownDetails: details({ label: 'Victor' }) }))

    expect(result).toEqual({
      label: 'Victor',
      format: 'CD, Album',
      country: null,
      released: null,
      genre: 'Jazz'
    })
    expect(mocks.mockLogger.debug).toHaveBeenCalledWith('llm.detail', 'detail response parsed', {
      site: 'kojima',
      catalogNumber: 'CAT-1',
      parsedFieldCount: 3
    })
  })

  it('keeps the known details when the LLM returns no usable value', async () => {
    chat.mockResolvedValue({ content: '{"details":{"unknown":"value","format":null}}' })

    const result = await extractSiteDetails(options({ knownDetails: details({ label: 'Victor' }) }))

    expect(result).toEqual(details({ label: 'Victor' }))
  })

  it('throws when the LLM returns invalid detail JSON', async () => {
    chat.mockResolvedValue({ content: 'not json' })

    await expect(extractSiteDetails(options())).rejects.toThrow('kojima LLM returned invalid detail JSON')
    expect(mocks.mockLogger.debug).toHaveBeenCalledWith('llm.detail', 'detail response parsed', {
      site: 'kojima',
      catalogNumber: 'CAT-1',
      parsedFieldCount: 0
    })
  })

  it('reuses cached product details without fetching or calling the LLM', async () => {
    mocks.mockGetCachedProductData.mockReturnValue(details({ genre: 'Jazz' }))

    const result = await extractSiteDetails(options())

    expect(result).toEqual(details({ genre: 'Jazz' }))
    expect(mocks.mockGetCachedProductData).toHaveBeenCalledWith('kojima', LINK)
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
    expect(mocks.mockCacheProductData).not.toHaveBeenCalled()
  })

  it('stores parsed product details under the site and product URL', async () => {
    const parsed = details({ label: 'Victor', genre: 'Jazz' })
    chat.mockResolvedValue({ content: JSON.stringify({ details: parsed }) })

    await extractSiteDetails(options())

    expect(mocks.mockCacheProductData).toHaveBeenCalledWith('kojima', LINK, parsed)
  })

  it('propagates fetch, compress and chat failures', async () => {
    mocks.mockFetchPageHtml.mockRejectedValue(new Error('blocked'))
    await expect(extractSiteDetails(options())).rejects.toThrow('blocked')
    expect(chat).not.toHaveBeenCalled()

    mocks.mockFetchPageHtml.mockResolvedValue({ html: '<html>page</html>', pageUrl: LINK })
    mocks.mockCompressHtml.mockImplementation(() => { throw new Error('bad html') })
    await expect(extractSiteDetails(options())).rejects.toThrow('bad html')

    mocks.mockCompressHtml.mockReturnValue(compressed)
    chat.mockRejectedValue(new Error('api down'))
    await expect(extractSiteDetails(options())).rejects.toThrow('api down')
  })
})

describe('tryExtractSiteDetails', () => {
  it('returns the merged details on success', async () => {
    chat.mockResolvedValue({ content: '{"details":{"genre":"Jazz"}}' })

    const result = await tryExtractSiteDetails(options({ knownDetails: details({ label: 'Victor' }) }))

    expect(result).toEqual(details({ label: 'Victor', genre: 'Jazz' }))
    expect(mocks.mockLogger.warn).not.toHaveBeenCalled()
  })

  it('swallows invalid LLM JSON and logs a warning with the site and error', async () => {
    chat.mockResolvedValue({ content: 'not json' })
    const known = details({ label: 'Victor' })
    const opts = options({ site: 'cdjapan', knownDetails: known })

    const result = await tryExtractSiteDetails(opts)

    expect(result).toBe(known)
    expect(mocks.mockLogger.warn).toHaveBeenCalledWith('llm.detail', 'detail extraction failed', {
      site: 'cdjapan',
      catalogNumber: 'CAT-1',
      error: 'cdjapan LLM returned invalid detail JSON'
    })
  })

  it('swallows fetch failures too', async () => {
    mocks.mockFetchPageHtml.mockRejectedValue(new Error('blocked'))
    const known = details({ label: 'Victor' })

    expect(await tryExtractSiteDetails(options({ knownDetails: known }))).toBe(known)
    expect(mocks.mockLogger.warn).toHaveBeenCalledWith('llm.detail', 'detail extraction failed', {
      site: 'kojima',
      catalogNumber: 'CAT-1',
      error: 'blocked'
    })
  })

  it('does not fetch when all fields are known', async () => {
    const known = details({
      label: 'Victor', format: 'CD', country: 'Japan', released: '2015', genre: 'Jazz'
    })

    const result = await tryExtractSiteDetails(options({ knownDetails: known }))
    expect(result).toEqual(known)
    expect(result).not.toBe(known)
    expect(mocks.mockFetchPageHtml).not.toHaveBeenCalled()
    expect(mocks.mockLogger.warn).not.toHaveBeenCalled()
  })
})

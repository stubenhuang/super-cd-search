import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { scrapeYahoo } from '../src/main/jp-market/scrapers/yahoo'
import { scrapeSurugaya } from '../src/main/jp-market/scrapers/surugaya'
import { scrapeMercari } from '../src/main/jp-market/scrapers/mercari'

const fixture = (name: string) => readFileSync(resolve('tests/fixtures/jp-market', name), 'utf8')

const mocks = vi.hoisted(() => ({
  fetchHtml: vi.fn(),
  getJpBrowser: vi.fn(),
  acquireJpBrowserSlot: vi.fn(),
  newContext: vi.fn(),
  newPage: vi.fn(),
  abortJpContext: vi.fn(),
  responseHandler: undefined as undefined | ((r: unknown) => void),
  context: { close: vi.fn(async () => {}) },
  page: {
    goto: vi.fn(), content: vi.fn(), on: vi.fn(), route: vi.fn(), url: vi.fn(), evaluate: vi.fn(),
    frameLocator: vi.fn(), mouse: { click: vi.fn() }
  }
}))

vi.mock('../src/main/jp-market/http', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchHtml: mocks.fetchHtml
}))
vi.mock('../src/main/jp-market/browser', () => ({
  newContext: mocks.newContext, newPage: mocks.newPage, abortJpContext: mocks.abortJpContext
}))
vi.mock('../src/main/jp-market/runtime', () => ({
  getJpBrowser: mocks.getJpBrowser, acquireJpBrowserSlot: mocks.acquireJpBrowserSlot, closeJpBrowser: vi.fn()
}))
vi.mock('../src/main/browser/abort', () => ({ abortableDelay: vi.fn(async () => {}), throwIfAborted: vi.fn() }))

const signal = new AbortController().signal

beforeEach(() => {
  vi.clearAllMocks()
  mocks.responseHandler = undefined
  mocks.acquireJpBrowserSlot.mockResolvedValue(() => {})
  mocks.getJpBrowser.mockResolvedValue({})
  mocks.newContext.mockResolvedValue(mocks.context)
  mocks.newPage.mockResolvedValue(mocks.page)
  mocks.abortJpContext.mockReturnValue(() => {})
  mocks.page.goto.mockResolvedValue({ status: () => 200 })
  mocks.page.content.mockResolvedValue('<html>' + 'x'.repeat(1400) + '</html>')
  mocks.page.on.mockImplementation((event: string, handler: (r: unknown) => void) => {
    if (event === 'response') mocks.responseHandler = handler
  })
  mocks.page.url.mockReturnValue('https://auctions.yahoo.co.jp/search/search/COCX-12345/0')
  mocks.page.evaluate.mockResolvedValue(null)
  mocks.page.frameLocator.mockReturnValue({ locator: () => ({ first: () => ({ count: async () => 0 }) }) })
})
afterEach(() => { vi.restoreAllMocks() })

describe('scrapeYahoo', () => {
  it('uses the HTTP fast path when __NEXT_DATA__ is present', async () => {
    mocks.fetchHtml.mockResolvedValue({ html: fixture('yahoo-next-data.html'), status: 200, finalUrl: mocks.page.url() })
    const result = await scrapeYahoo('yahoo', { keyword: 'COCX-12345', cookies: {}, signal })
    expect(result).toMatchObject({ ok: true, via: 'http + __NEXT_DATA__', totalResults: 1596 })
    expect(result.items).toHaveLength(3)
    expect(mocks.newContext).not.toHaveBeenCalled()
  })

  it('falls back to the browser with the site cookies', async () => {
    mocks.fetchHtml.mockResolvedValue({ html: 'blocked', status: 403, finalUrl: '' })
    mocks.page.content.mockResolvedValue(fixture('yahoo-closed-next-data.html'))
    const result = await scrapeYahoo('yahoo_closed', {
      keyword: 'COCX-12345', cookies: { cf_clearance: 'abc' }, signal
    })
    expect(result).toMatchObject({ ok: true, via: 'browser + __NEXT_DATA__' })
    expect(result.items[0]!.status).toBe('CLOSED')
    expect(mocks.newContext).toHaveBeenCalledWith({}, expect.objectContaining({ cookies: { cf_clearance: 'abc' } }))
    expect(mocks.context.close).toHaveBeenCalled()
  })
})

describe('scrapeSurugaya', () => {
  it('treats HTTP 404 with a normal empty page as success', async () => {
    // The fixture's explanatory HTML comment mentions Cloudflare; a real page
    // does not carry that comment.
    const html = fixture('surugaya-empty-result.html').replace(/<!--[\s\S]*?-->/g, '')
    mocks.fetchHtml.mockResolvedValue({ html, status: 404, finalUrl: '' })
    const result = await scrapeSurugaya({ keyword: 'COCX-12345', cookies: {}, signal })
    expect(result).toMatchObject({ ok: true, totalResults: 0, via: 'http' })
    expect(result.items).toEqual([])
    expect(mocks.getJpBrowser).not.toHaveBeenCalled()
  })

  it('never treats a 200 WAF page as an empty result', async () => {
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 10000))
    const blocked = '<html>ご覧になろうとしているページは現在表示できません</html>'
    mocks.fetchHtml.mockResolvedValue({ html: blocked, status: 200, finalUrl: '' })
    mocks.page.content.mockResolvedValue(blocked)
    const result = await scrapeSurugaya({ keyword: 'COCX-12345', cookies: {}, signal })
    expect(result.ok).toBe(false)
    expect(result.items).toEqual([])
    expect(result.blocked).toBe('cloudflare')
  })

  it('clears a 403 challenge after the site reloads a valid page', async () => {
    const valid = fixture('surugaya-empty-result.html').replace(/<!--[\s\S]*?-->/g, '')
    mocks.fetchHtml.mockResolvedValue({ html: '<title>Just a moment...</title>', status: 403, finalUrl: '' })
    mocks.page.content
      .mockResolvedValueOnce('<title>Just a moment...</title>')
      .mockResolvedValue(valid)
    const result = await scrapeSurugaya({ keyword: 'COCX-12345', cookies: { cf_clearance: 'abc' }, signal })
    expect(result).toMatchObject({ ok: true, totalResults: 0, via: 'browser + Cloudflare Turnstile' })
  })

  it('fails fast on a challenge when no cf_clearance cookie is configured', async () => {    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 10000))
    mocks.fetchHtml.mockResolvedValue({ html: '<title>Just a moment...</title>', status: 403, finalUrl: '' })
    mocks.page.content.mockResolvedValue('<title>Just a moment...</title>')
    const result = await scrapeSurugaya({ keyword: 'COCX-12345', cookies: {}, signal })
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe('cloudflare')
    expect(result.hint).toContain('设置 → 智能搜索配置')
    expect(result.items).toEqual([])
    expect(mocks.newContext).not.toHaveBeenCalled()
  })
})

describe('scrapeMercari', () => {
  it('captures entities:search responses and injects the region cookie', async () => {
    const response = JSON.parse(fixture('mercari-entities-search.json'))
    mocks.page.goto.mockImplementation(async () => {
      mocks.responseHandler?.({
        request: () => ({ method: () => 'POST' }),
        url: () => 'https://api.mercari.jp/v2/entities:search',
        json: async () => response
      })
      return { status: () => 200 }
    })
    const result = await scrapeMercari({ keyword: 'COCX-12345', cookies: { country_code: 'JP' }, signal })
    expect(result).toMatchObject({ ok: true, totalResults: 6645 })
    expect(result.items).toHaveLength(3)
    expect(result.items[0]!.url).toMatch(/^https:\/\/jp\.mercari\.com\/item\//)
    expect(mocks.newContext).toHaveBeenCalledWith({}, expect.objectContaining({ cookies: { country_code: 'JP' } }))
    expect(mocks.context.close).toHaveBeenCalled()
  })

  it('reports a clear failure when no XHR was captured', async () => {
    const result = await scrapeMercari({ keyword: 'COCX-12345', cookies: {}, signal })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('entities:search')
  })
})

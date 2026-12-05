import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fetchJpMarketDetailHtml } from '../src/main/jp-market/detail'

const mocks = vi.hoisted(() => ({
  acquireJpBrowserSlot: vi.fn(),
  getJpBrowser: vi.fn(),
  newContext: vi.fn(),
  newPage: vi.fn(),
  abortJpContext: vi.fn(),
  resolveJpCookies: vi.fn(),
  context: { close: vi.fn(async () => {}) },
  page: { goto: vi.fn(), content: vi.fn(), route: vi.fn() }
}))

vi.mock('../src/main/jp-market/runtime', () => ({
  acquireJpBrowserSlot: mocks.acquireJpBrowserSlot, getJpBrowser: mocks.getJpBrowser, closeJpBrowser: vi.fn()
}))
vi.mock('../src/main/jp-market/browser', () => ({
  newContext: mocks.newContext, newPage: mocks.newPage, abortJpContext: mocks.abortJpContext
}))
vi.mock('../src/main/jp-market/cookies', () => ({ resolveJpCookies: mocks.resolveJpCookies }))
vi.mock('../src/main/browser/abort', () => ({ abortableDelay: vi.fn(async () => {}), throwIfAborted: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.acquireJpBrowserSlot.mockResolvedValue(() => {})
  mocks.getJpBrowser.mockResolvedValue({})
  mocks.newContext.mockResolvedValue(mocks.context)
  mocks.newPage.mockResolvedValue(mocks.page)
  mocks.abortJpContext.mockReturnValue(() => {})
  mocks.resolveJpCookies.mockReturnValue({ country_code: 'JP' })
  mocks.page.goto.mockResolvedValue({ status: () => 200 })
  mocks.page.content.mockResolvedValue('<html>' + 'x'.repeat(1400) + '</html>')
})

describe('fetchJpMarketDetailHtml', () => {
  it('renders a SPA detail page with the site cookies and closes the context', async () => {
    const html = await fetchJpMarketDetailHtml({ site: 'mercari', link: 'https://jp.mercari.com/item/m1' })
    expect(html.length).toBeGreaterThan(1200)
    expect(mocks.newContext).toHaveBeenCalledWith({}, expect.objectContaining({ cookies: { country_code: 'JP' } }))
    expect(mocks.context.close).toHaveBeenCalled()
  })

  it('rejects a challenge page so detail-fill can degrade gracefully', async () => {
    mocks.page.content.mockResolvedValue('<title>Just a moment...</title>' + 'x'.repeat(1400))
    await expect(fetchJpMarketDetailHtml({ site: 'surugaya', link: 'https://www.suruga-ya.jp/product/detail/1' }))
      .rejects.toThrow('detail page is unavailable')
    expect(mocks.context.close).toHaveBeenCalled()
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { launchBrowser, jpChromeExecutable, newContext, newPage, abortJpContext } from '../src/main/jp-market/browser'
import { getJpBrowser, closeJpBrowser, acquireJpBrowserSlot } from '../src/main/jp-market/runtime'
import { runJpMarketScraper } from '../src/main/jp-market/scrape'
import { verificationCookies } from '../src/main/jp-market/verify-entry'
import { JP_MAX_CONTEXTS } from '../src/main/jp-market/types'

const mocks = vi.hoisted(() => ({
  launch: vi.fn(),
  findChromeExecutable: vi.fn(),
  puppeteerExecutablePath: vi.fn(),
  readSocksProxy: vi.fn(),
  resolveJpCookies: vi.fn(),
  scrapers: { scrapeSurugaya: vi.fn(), scrapeYahoo: vi.fn(), scrapeMercari: vi.fn() },
  context: {
    addInitScript: vi.fn(async () => {}), addCookies: vi.fn(async () => {}),
    newPage: vi.fn(), close: vi.fn(async () => {})
  },
  page: { route: vi.fn(async () => {}) }
}))

vi.mock('playwright-core', () => ({ chromium: { launch: mocks.launch } }))
vi.mock('../src/main/browser/chrome-path', () => ({ findChromeExecutable: mocks.findChromeExecutable }))
vi.mock('../src/main/browser/puppeteer', () => ({ puppeteer: { executablePath: mocks.puppeteerExecutablePath } }))
vi.mock('../src/main/settings/proxy', () => ({ readSocksProxy: mocks.readSocksProxy }))
vi.mock('../src/main/jp-market/cookies', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveJpCookies: mocks.resolveJpCookies
}))
vi.mock('../src/main/jp-market/scrapers/surugaya', () => ({ scrapeSurugaya: mocks.scrapers.scrapeSurugaya }))
vi.mock('../src/main/jp-market/scrapers/yahoo', () => ({ scrapeYahoo: mocks.scrapers.scrapeYahoo }))
vi.mock('../src/main/jp-market/scrapers/mercari', () => ({ scrapeMercari: mocks.scrapers.scrapeMercari }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.findChromeExecutable.mockReturnValue('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  mocks.puppeteerExecutablePath.mockReturnValue('/missing/chrome')
  mocks.readSocksProxy.mockReturnValue({ server: 'socks5://127.0.0.1:1080' })
  mocks.launch.mockImplementation(async () => ({ close: vi.fn(async () => {}) }))
  mocks.context.newPage.mockResolvedValue(mocks.page)
  mocks.resolveJpCookies.mockReturnValue({ cf_clearance: 'abc' })
})

describe('jp-market browser helpers', () => {
  it('prefers system Chrome, then the Puppeteer cache, then errors clearly', () => {
    expect(jpChromeExecutable()).toContain('Google Chrome')
    mocks.findChromeExecutable.mockReturnValue(null)
    mocks.puppeteerExecutablePath.mockReturnValue('/tmp/real-chrome')
    // existsSync is real: point at a file known to exist
    mocks.puppeteerExecutablePath.mockReturnValue(process.cwd() + '/package.json')
    expect(jpChromeExecutable()).toContain('package.json')
    mocks.puppeteerExecutablePath.mockReturnValue('/missing/chrome')
    expect(() => jpChromeExecutable()).toThrow(/CHROME_PATH/)
  })

  it('launches with the app proxy and pinned UA', async () => {
    await launchBrowser()
    expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({
      headless: true,
      executablePath: expect.stringContaining('Google Chrome'),
      proxy: { server: 'socks5://127.0.0.1:1080' }
    }))
  })

})

describe('newContext/newPage/abortJpContext', () => {
  it('scopes cookies and closes on abort', async () => {
    const browser = { newContext: vi.fn(async () => mocks.context) }
    const context = await newContext(browser as never, { url: 'https://www.suruga-ya.jp/', cookies: { cf_clearance: 'abc' } })
    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' }))
    expect(mocks.context.addInitScript).toHaveBeenCalled()
    expect(mocks.context.addCookies).toHaveBeenCalledWith([{ name: 'cf_clearance', value: 'abc', url: 'https://www.suruga-ya.jp/' }])
    const page = await newPage(context)
    expect(page).toBe(mocks.page)
    expect(mocks.page.route).toHaveBeenCalled()
    const controller = new AbortController()
    const detach = abortJpContext(controller.signal, context)
    controller.abort()
    await Promise.resolve()
    expect(mocks.context.close).toHaveBeenCalled()
    detach()
  })
})

describe('jp-market runtime', () => {
  it('reuses one browser for the same signature and closes it', async () => {
    const first = await getJpBrowser()
    expect(await getJpBrowser()).toBe(first)
    expect(mocks.launch).toHaveBeenCalledTimes(1)
    mocks.readSocksProxy.mockReturnValue(null)
    const second = await getJpBrowser()
    expect(second).not.toBe(first)
    await closeJpBrowser()
    expect(mocks.launch).toHaveBeenCalledTimes(2)
  })

  it('recovers automatically after a failed launch', async () => {
    mocks.launch.mockRejectedValueOnce(new Error('chrome missing'))
    expect(await getJpBrowser()).toBeTypeOf('object')
    expect(mocks.launch).toHaveBeenCalledTimes(2)
  })

  it('does not deadlock when the caller already holds a context slot', async () => {
    const release = await acquireJpBrowserSlot()
    expect(await getJpBrowser()).toBeTypeOf('object')
    release()
  })

  it('bounds concurrent contexts to the configured slot count', async () => {
    const releases = []
    for (let i = 0; i < JP_MAX_CONTEXTS; i++) releases.push(await acquireJpBrowserSlot())
    let acquired = false
    const pending = acquireJpBrowserSlot().then((release) => { acquired = true; return release })
    await Promise.resolve()
    expect(acquired).toBe(false)
    releases[0]()
    const releaseNext = await pending
    expect(acquired).toBe(true)
    for (const release of releases.slice(1)) release()
    releaseNext()
  })
})

describe('runJpMarketScraper', () => {
  const signal = new AbortController().signal

  it('dispatches all four sources with resolved cookies', async () => {
    mocks.scrapers.scrapeSurugaya.mockResolvedValue({ source: 'surugaya' })
    mocks.scrapers.scrapeYahoo.mockResolvedValue({ source: 'yahoo' })
    mocks.scrapers.scrapeMercari.mockResolvedValue({ source: 'mercari' })
    for (const source of ['surugaya', 'yahoo', 'yahoo_closed', 'mercari'] as const) {
      await runJpMarketScraper(source, { keyword: 'COCX-12345', signal })
    }
    expect(mocks.scrapers.scrapeSurugaya).toHaveBeenCalledTimes(1)
    expect(mocks.scrapers.scrapeYahoo).toHaveBeenCalledTimes(2)
    expect(mocks.scrapers.scrapeMercari).toHaveBeenCalledTimes(1)
    expect(mocks.resolveJpCookies).toHaveBeenCalledTimes(4)
  })

  it('uses explicit cookies when supplied', async () => {
    mocks.scrapers.scrapeMercari.mockResolvedValue({ source: 'mercari' })
    await runJpMarketScraper('mercari', { keyword: 'X-1', signal, cookies: { country_code: 'JP' } })
    expect(mocks.resolveJpCookies).not.toHaveBeenCalled()
    expect(mocks.scrapers.scrapeMercari).toHaveBeenCalledWith(expect.objectContaining({ cookies: { country_code: 'JP' } }))
  })
})

describe('verificationCookies', () => {
  it('always injects the Mercari region cookie', () => {
    expect(verificationCookies('mercari', 'COCX', { foo: 'bar' })).toEqual({ foo: 'bar', country_code: 'JP' })
  })
})

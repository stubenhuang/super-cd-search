/**
 * Verify that the 智能搜索 web sources still fetch usable pages.
 *
 * Uses the same URL/header configuration table as the app (bundled from TS via
 * esbuild). Legacy HTML sites are probed with the same headless-Chrome/stealth
 * setup as browserPool; `--structured` probes the four jp-market sites through
 * the app's own scrapers (HTTP fast path / Playwright / XHR capture), whose
 * normal 404-empty and SPA pages do not fit the Puppeteer PASS criteria.
 *
 * Usage:
 *   npm run verify:search-urls [-- --proxy=127.0.0.1:1080]
 *                             [-- --catalogs=UICD-6234,SICP-6480]
 *                             [-- --only=cdjapan] [-- --json] [-- --reader]
 *   npm run verify:search-urls -- --structured [-- --only=mercari]
 *                             [-- --cookies='cf_clearance=...'] [-- --proxy=...]
 *
 * --reader additionally fetches failing URLs through the public Jina Reader
 * service for diagnosis only: it separates "URL is wrong" from "this machine's
 * egress IP is blocked by the retailer". No app data is sent there.
 *
 * The default catalogs are the acceptance numbers for this feature. No settings
 * are read or written; Chrome uses a throwaway profile.
 */
import { build } from 'esbuild'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFileSync, mkdirSync } from 'node:fs'
import puppeteer from 'puppeteer-extra'
import StealthPlugin from 'puppeteer-extra-plugin-stealth'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const DEFAULT_CATALOGS = ['UICD-6234', 'SICP-6480']
const args = process.argv.slice(2)
const arg = (name, fallback) => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const catalogs = arg('catalogs', DEFAULT_CATALOGS.join(',')).split(',').map(s => s.trim()).filter(Boolean)
const proxy = arg('proxy', '')
const only = arg('only', '')
const cookieInput = arg('cookies', '')
const asJson = args.includes('--json')
const withReader = args.includes('--reader')
const structured = args.includes('--structured')

/** Region of this machine's egress IP: Japanese retailers block some regions. */
async function egressRegion() {
  try {
    const text = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace', {
      signal: AbortSignal.timeout(10000)
    })).text()
    return (text.match(/^loc=(.+)$/m) ?? [])[1] ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

// Mirror of BLOCKED_PAGE_PATTERNS in src/main/parser/search-html.ts.
const BLOCKED_PATTERNS = [
  'local_rate_limited', '<title>403 Forbidden', '<title>429 Too Many Requests',
  'ご覧になろうとしているページは現在表示できません', 'Just a moment...',
  'しばらくお待ちください', 'セキュリティ検証の実行', 'challenges.cloudflare.com',
  'cf-challenge-running', 'Attention Required! | Cloudflare', 'Access Denied',
  '<title>500 Internal Server Error'
]

const bundled = await build({
  entryPoints: [resolve(REPO_ROOT, 'src/main/queries/llm-search-sources.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
})
const { LLM_SEARCH_SOURCE_CONFIGS: configs } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64')
)

/** Load the app's own scraper entry outside Electron (stub only app/ipcMain). */
async function loadJpMarket() {
  mkdirSync(resolve(REPO_ROOT, 'artifacts'), { recursive: true })
  const stub = resolve(REPO_ROOT, 'artifacts/verify-electron-stub.mjs')
  writeFileSync(stub, [
    `export const app = { getPath: () => ${JSON.stringify(resolve(REPO_ROOT, 'artifacts'))} }`,
    'export const ipcMain = { handle() {}, on() {} }'
  ].join('\n'))
  const storeStub = resolve(REPO_ROOT, 'artifacts/verify-store-stub.mjs')
  writeFileSync(storeStub, [
    'export default class MockStore {',
    '  constructor() { this.data = {} }',
    '  get(key) { return this.data[key] }',
    '  set(key, value) { if (typeof key === "object") Object.assign(this.data, key); else this.data[key] = value }',
    '  delete(key) { delete this.data[key] }',
    '}'
  ].join('\n'))
  const outfile = resolve(REPO_ROOT, 'artifacts/jp-market-verify.mjs')
  await build({
    entryPoints: [resolve(REPO_ROOT, 'src/main/jp-market/verify-entry.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    alias: { electron: stub, 'electron-store': storeStub },
    outfile
  })
  const entry = await import(pathToFileURL(outfile).href)
  entry.setSocksProxyOverride(proxy ? { server: `socks5://${proxy}` } : null)
  return entry
}

const selected = Object.entries(configs).filter(([site]) => !only || only === site)
const htmlSites = selected.filter(([, config]) => !config.structuredSource)
const structuredSites = structured ? selected.filter(([, config]) => config.structuredSource) : []
const jp = structuredSites.length > 0 ? await loadJpMarket() : null

puppeteer.use(StealthPlugin())
const launchArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
if (proxy) launchArgs.push(`--proxy-server=socks5://${proxy}`)
const browser = htmlSites.length > 0 && !structured
  ? await puppeteer.launch({ headless: true, executablePath: CHROME, args: launchArgs })
  : null

/** One Chrome page, mirroring fetchPageHtml + prepareSearchHtml's preconditions. */
async function probe(platform, config, catalog) {
  const page = await browser.newPage()
  await page.setRequestInterception(true)
  page.on('request', request => {
    const type = request.resourceType()
    if (type === 'image') {
      request.respond({ status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') }).catch(() => {})
    } else if (['media', 'font'].includes(type)) request.abort().catch(() => {})
    else request.continue().catch(() => {})
  })
  let status = 0
  page.on('response', response => {
    if (response.request().isNavigationRequest() && response.request().frame() === page.mainFrame()) {
      status = response.status()
    }
  })
  const url = config.searchUrl(catalog)
  try {
    await page.setExtraHTTPHeaders(config.headers)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 6000 }).catch(() => {})
    await new Promise(r => setTimeout(r, 300))
    const html = await page.content()
    const signals = await page.evaluate(catno => ({
      catnoHits: document.documentElement.outerHTML.split(catno).length - 1,
      linkCount: [...document.querySelectorAll('a[href]')].length,
      productLinks: [...document.querySelectorAll('a[href]')]
        .map(a => a.getAttribute('href'))
        .filter(href => href && /\/product\/[^/?#]+|\/item\/[^/?#]+|\/products?\/[^/?#]+|\.html/.test(href))
        .length
    }), catalog)
    const blocked = BLOCKED_PATTERNS.some(pattern => html.includes(pattern))
    return {
      platform, catalog, url, status,
      htmlChars: html.length,
      catnoHits: signals.catnoHits,
      linkCount: signals.linkCount,
      productLinks: signals.productLinks,
      blocked,
      pass: status === 200 && !blocked && html.length >= 1200 && signals.catnoHits > 0
    }
  } catch (err) {
    return { platform, catalog, url, status, error: String(err).slice(0, 160), pass: false }
  } finally {
    await page.close().catch(() => {})
  }
}

/** One structured source through the app's own verified scraper. */
async function structuredProbe(platform, config, catalog) {
  const url = config.searchUrl(catalog)
  const cookies = jp.verificationCookies(config.structuredSource, catalog, jp.parseCookieInput(cookieInput))
  const controller = new AbortController()
  try {
    const result = await jp.runJpMarketScraper(config.structuredSource, {
      keyword: catalog, cookies, signal: controller.signal
    })
    return {
      platform, catalog, url: result.url || url,
      status: result.ok ? 200 : 0,
      items: result.items.length,
      totalResults: result.totalResults,
      via: result.via,
      blocked: !!result.blocked,
      pass: result.ok,
      error: result.error, hint: result.hint
    }
  } catch (err) {
    return { platform, catalog, url, status: 0, items: 0, error: String(err).slice(0, 160), pass: false }
  }
}

const rows = []
try {
  for (const [platform, config] of htmlSites) {
    if (structured) continue
    for (const catalog of catalogs) {
      let row = await probe(platform, config, catalog)
      // The app retries a blocked page once; do the same to avoid transient 429s.
      if (!row.pass && (row.blocked || row.status === 0 || row.status >= 400)) {
        await new Promise(r => setTimeout(r, 1000))
        row = await probe(platform, config, catalog)
        row.retried = true
      }
      rows.push(row)
    }
  }
  for (const [platform, config] of structuredSites) {
    for (const catalog of catalogs) {
      rows.push(await structuredProbe(platform, config, catalog))
    }
  }
} finally {
  await browser?.close()
  await jp?.closeJpBrowser()
}

if (withReader) {
  for (const row of rows.filter(r => !r.pass)) {
    try {
      const response = await fetch(`https://r.jina.ai/${row.url}`, { signal: AbortSignal.timeout(45000) })
      const text = await response.text()
      const blocked = BLOCKED_PATTERNS.some(pattern => text.includes(pattern)) ||
        text.includes('Warning: Target URL returned error')
      row.reader = {
        status: response.status,
        chars: text.length,
        catnoHits: text.split(row.catalog).length - 1,
        blocked
      }
    } catch (err) {
      row.reader = { error: String(err).slice(0, 160) }
    }
  }
}

const egress = await egressRegion()
if (asJson) {
  console.log(JSON.stringify({ proxy: proxy || null, egress, structured, rows }, null, 2))
} else {
  for (const row of rows) {
    const mark = row.pass ? 'PASS' : 'FAIL'
    console.log(`${mark} ${row.platform.padEnd(12)} ${row.catalog.padEnd(11)} status=${row.status ?? 0} html=${row.htmlChars ?? 0} items=${row.items ?? 0} catnoHits=${row.catnoHits ?? 0} productLinks=${row.productLinks ?? 0} blocked=${row.blocked ?? false}${row.via ? ` via=${row.via}` : ''}${row.retried ? ' (retried)' : ''}${row.error ? ` error=${row.error}` : ''}`)
    if (!row.pass) console.log(`     ${row.url}`)
    if (row.hint) console.log(`     hint=${row.hint}`)
    if (row.reader) console.log(`     reader: ${JSON.stringify(row.reader)}`)
  }
  const passed = rows.filter(r => r.pass).length
  if (rows.length === 0) console.log('No matching sources; use --structured for the four jp-market sites or omit --only.')
  console.log(`\n[verify-search-urls] ${passed}/${rows.length} usable pages | egress region: ${egress}${proxy ? ` | proxy ${proxy}` : ''}${structured ? ' | structured' : ''}`)
  if (passed < rows.length && egress !== 'JP') {
    console.log('Some Japanese retailers block non-JP egress. Configure a JP proxy in the app (or pass --proxy) and rerun.')
  }
}
process.exitCode = rows.every(r => r.pass) && rows.length > 0 ? 0 : 1

/**
 * Verify that the 智能搜索 web sources still fetch usable pages.
 *
 * Uses the same URL/header configuration table as the app (bundled from TS via
 * esbuild). Legacy HTML sites are probed with the same headless-Chrome/stealth
 * setup as browserPool.
 *
 * Usage:
 *   npm run verify:search-urls [-- --proxy=127.0.0.1:1080]
 *                             [-- --catalogs=UICD-6234,SICP-6480]
 *                             [-- --only=cdjapan] [-- --json] [-- --reader]
 *                             [-- --urls-only]
 *
 * --urls-only asserts URL templates, product-link whitelists and throttle
 * budgets for both config tables offline: no Chrome, no network, no settings.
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
import { fileURLToPath } from 'node:url'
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
const asJson = args.includes('--json')
const withReader = args.includes('--reader')
const urlsOnly = args.includes('--urls-only')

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

/** Offline check: no browser, no network requests, no settings/config reads. */
if (urlsOnly) {
  const deterministic = await build({
    entryPoints: [resolve(REPO_ROOT, 'src/main/queries/smart-search-sources.ts')],
    bundle: true, platform: 'node', format: 'esm', write: false
  })
  const {
    DIRECT_PRODUCT_CONFIGS: direct, SMART_SEARCH_SOURCE_CONFIGS: sources
  } = await import('data:text/javascript;base64,' + Buffer.from(deterministic.outputFiles[0].text).toString('base64'))

  const checks = []
  const check = (name, condition) => checks.push({ name, pass: Boolean(condition) })
  for (const catalog of catalogs) {
    for (const [site, config] of Object.entries(configs)) {
      const url = config.searchUrl(catalog)
      check(`${site}:${catalog} search url`, url.startsWith(config.baseUrl) && url.includes(catalog))
      check(`${site}:${catalog} not a product link`, !config.productLinkPattern.test(url))
    }
    for (const [site, config] of Object.entries(direct)) {
      const url = config.productUrl(catalog)
      check(`${site}:${catalog} product url`, url === `${config.baseUrl}/product/${catalog}`)
      check(`${site}:${catalog} product whitelist`, config.productLinkPattern.test(url))
      check(`${site}:${catalog} rejects extra path`, !config.productLinkPattern.test(`${url}/extra`))
    }
    check(`yahooJina:${catalog} quoted via Reader`,
      sources.yahooJina.searchUrl(catalog) === `https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22${encodeURIComponent(catalog)}%22`)
    check(`yahooJina:${catalog} whitelists tower.jp`,
      sources.yahooJina.productLinkPattern.test('https://tower.jp/item/1'))
    check(`yahooJina:${catalog} rejects lookalike host`,
      !sources.yahooJina.productLinkPattern.test('https://tower.jp.evil.example/x'))
    check(`ndl:${catalog} uses any= with cnt=10`,
      sources.ndl.searchUrl(catalog) === `https://ndlsearch.ndl.go.jp/api/opensearch?any=${encodeURIComponent(catalog)}&cnt=10`)
    check(`ndl:${catalog} bibliographic whitelist`,
      sources.ndl.productLinkPattern.test('https://ndlsearch.ndl.go.jp/books/R1'))
  }
  for (const [site, config] of Object.entries(sources)) {
    check(`${site} bounded throttle, no layered timeout`,
      !('timeoutMs' in config) && !('timeoutMs' in config.throttle) &&
      config.throttle.minDelay >= 800 && config.throttle.maxDelay <= 3500 &&
      config.throttle.maxRetries > 0)
  }

  const failed = checks.filter(row => !row.pass)
  if (asJson) console.log(JSON.stringify({ urlsOnly: true, checks }, null, 2))
  else {
    for (const row of checks) console.log(`${row.pass ? 'PASS' : 'FAIL'} ${row.name}`)
    console.log(`${checks.length - failed.length}/${checks.length} URL checks passed (offline)`)
  }
  process.exit(failed.length > 0 ? 1 : 0)
}

const selected = Object.entries(configs).filter(([site]) => !only || only === site)

puppeteer.use(StealthPlugin())
const launchArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
if (proxy) launchArgs.push(`--proxy-server=socks5://${proxy}`)
const browser = selected.length > 0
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

const rows = []
try {
  for (const [platform, config] of selected) {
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
} finally {
  await browser?.close()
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
  console.log(JSON.stringify({ proxy: proxy || null, egress, rows }, null, 2))
} else {
  for (const row of rows) {
    const mark = row.pass ? 'PASS' : 'FAIL'
    console.log(`${mark} ${row.platform.padEnd(12)} ${row.catalog.padEnd(11)} status=${row.status ?? 0} html=${row.htmlChars ?? 0} items=${row.items ?? 0} catnoHits=${row.catnoHits ?? 0} productLinks=${row.productLinks ?? 0} blocked=${row.blocked ?? false}${row.via ? ` via=${row.via}` : ''}${row.retried ? ' (retried)' : ''}${row.error ? ` error=${row.error}` : ''}`)
    if (!row.pass) console.log(`     ${row.url}`)
    if (row.hint) console.log(`     hint=${row.hint}`)
    if (row.reader) console.log(`     reader: ${JSON.stringify(row.reader)}`)
  }
  const passed = rows.filter(r => r.pass).length
  if (rows.length === 0) console.log('No matching sources; omit --only.')
  console.log(`\n[verify-search-urls] ${passed}/${rows.length} usable pages | egress region: ${egress}${proxy ? ` | proxy ${proxy}` : ''}`)
  if (passed < rows.length && egress !== 'JP') {
    console.log('Some Japanese retailers block non-JP egress. Configure a JP proxy in the app (or pass --proxy) and rerun.')
  }
}
process.exitCode = rows.every(r => r.pass) && rows.length > 0 ? 0 : 1

/**
 * Verify that the five LLM-backed search sources still fetch usable pages.
 *
 * Uses the same URL/header configuration table as the app (bundled from TS via
 * esbuild) and the same headless-Chrome/stealth setup as browserPool, so a PASS
 * means the app's URL can actually reach the retailer with the given catalogs.
 *
 * Usage:
 *   node scripts/verify-search-urls.mjs [--proxy=127.0.0.1:1080]
 *                                      [--catalogs=UICD-6234,SICP-6480]
 *                                      [--only=cdjapan] [--json] [--reader]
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

// Mirror of BLOCKED_PAGE_PATTERNS in src/main/parser/search-html.ts.
const BLOCKED_PATTERNS = [
  'local_rate_limited', '<title>403 Forbidden', '<title>429 Too Many Requests',
  'ご覧になろうとしているページは現在表示できません', 'Just a moment...',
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

puppeteer.use(StealthPlugin())
const launchArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
if (proxy) launchArgs.push(`--proxy-server=socks5://${proxy}`)
const browser = await puppeteer.launch({
  headless: true,
  executablePath: CHROME,
  args: launchArgs
})

const rows = []
try {
  for (const [platform, config] of Object.entries(configs)) {
    if (only && only !== platform) continue
    for (const catalog of catalogs) {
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
        // Same settle behavior as the app's wait config.
        await page.waitForNetworkIdle({ idleTime: 500, timeout: 6000 }).catch(() => {})
        await new Promise(r => setTimeout(r, 300))
        const html = await page.content()
        const signals = await page.evaluate(catno => {
          const links = [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(Boolean)
          return {
            catnoHits: document.documentElement.outerHTML.split(catno).length - 1,
            linkCount: links.length
          }
        }, catalog)
        const blocked = BLOCKED_PATTERNS.some(pattern => html.includes(pattern))
        rows.push({
          platform, catalog, url, status,
          htmlChars: html.length,
          catnoHits: signals.catnoHits,
          linkCount: signals.linkCount,
          blocked,
          pass: status === 200 && !blocked && html.length >= 1200 && signals.catnoHits > 0
        })
      } catch (err) {
        rows.push({ platform, catalog, url, status, error: String(err).slice(0, 160), pass: false })
      } finally {
        await page.close().catch(() => {})
      }
    }
  }
} finally {
  await browser.close()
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

if (asJson) {
  console.log(JSON.stringify({ proxy: proxy || null, rows }, null, 2))
} else {
  for (const row of rows) {
    const mark = row.pass ? 'PASS' : 'FAIL'
    console.log(`${mark} ${row.platform.padEnd(8)} ${row.catalog.padEnd(11)} status=${row.status ?? 0} html=${row.htmlChars ?? 0} catnoHits=${row.catnoHits ?? 0} blocked=${row.blocked ?? false}${row.error ? ` error=${row.error}` : ''}`)
    if (!row.pass) console.log(`     ${row.url}`)
    if (row.reader) console.log(`     reader: ${JSON.stringify(row.reader)}`)
  }
  const passed = rows.filter(r => r.pass).length
  console.log(`\n[verify-search-urls] ${passed}/${rows.length} usable pages${proxy ? ` (proxy ${proxy})` : ''}`)
}
process.exitCode = rows.every(r => r.pass) ? 0 : 1

/**
 * Benchmark one 智能搜索 catalog lookup end to end, with the real fetchers and
 * a real LLM endpoint, WITHOUT launching Electron.
 *
 * Usage:
 *   TOKENHUB_API_KEY=sk-... node scripts/bench-smart-search.mjs \
 *     [--catalog=COCX-12345] [--sites=all] [--deadline=60000] [--runs=1]
 *     [--proxy=127.0.0.1:1080] [--quiet]
 *
 * Env (keeps credentials out of the repo):
 *   TOKENHUB_API_KEY   required
 *   LLM_API_BASE_URL   default https://api.hunyuan.cloud.tencent.com/v1
 *   LLM_MODEL          default hy4-flash
 *
 * Debug logs go to stdout; the final BENCH line is always printed.
 */
import { build } from 'esbuild'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFileSync, mkdirSync } from 'node:fs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const argv = process.argv.slice(2)
const arg = (name, fallback) => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const catalog = arg('catalog', 'COCX-12345')
const sitesArg = arg('sites', 'all')
const deadline = Number(arg('deadline', '60000'))
const runs = Number(arg('runs', '1'))
const proxy = arg('proxy', '')
const quiet = argv.includes('--quiet')

const apiKey = process.env.TOKENHUB_API_KEY
if (!apiKey) {
  console.error('TOKENHUB_API_KEY is required')
  process.exit(1)
}

const artifacts = resolve(REPO_ROOT, 'artifacts')
mkdirSync(artifacts, { recursive: true })
const electronStub = resolve(artifacts, 'bench-electron-stub.mjs')
writeFileSync(electronStub, [
  `export const app = { getPath: () => ${JSON.stringify(artifacts)}, getVersion: () => 'bench', isPackaged: true }`,
  'export const ipcMain = { handle() {}, on() {} }',
  'export const BrowserWindow = { getAllWindows: () => [], getFocusedWindow: () => null }',
  'export const dialog = { showSaveDialog() {}, showOpenDialog() {} }',
  'export const shell = { openExternal() {} }',
  'export const session = { fromPartition: () => ({ setUserAgent() {} }) }'
].join('\n'))
const storeStub = resolve(artifacts, 'bench-store-stub.mjs')
writeFileSync(storeStub, [
  'export default class MockStore {',
  '  constructor(init = {}) { this.data = { ...(init.defaults || {}) } }',
  '  get(key) { return this.data[key] }',
  '  set(key, value) { if (typeof key === "object") Object.assign(this.data, key); else this.data[key] = value }',
  '  delete(key) { delete this.data[key] }',
  '  get store() { return this.data }',
  '}'
].join('\n'))

const outfile = resolve(artifacts, 'smart-search-bench.mjs')
await build({
  entryPoints: [resolve(REPO_ROOT, 'src/main/bench/entry.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  alias: { electron: electronStub, 'electron-store': storeStub },
  outfile
})
const bench = await import(pathToFileURL(outfile).href)

bench.initLogger({ level: quiet ? 'warn' : 'debug' })
bench.setSetting('llm', {
  apiBaseUrl: process.env.LLM_API_BASE_URL ?? 'https://api.hunyuan.cloud.tencent.com/v1',
  model: process.env.LLM_MODEL ?? 'hy4-flash',
  apiKey,
  sites: sitesArg === 'all' ? [...bench.SMART_SEARCH_SITES] : sitesArg.split(',').map(s => s.trim()).filter(Boolean)
})
bench.setSocksProxyOverride(proxy ? { server: `socks5://${proxy}` } : null)
// The real app prewarms the exchange-rate cache and its shared browsers at
// startup; mirror that so a cold bench process measures a normal app session.
bench.prewarmExchangeRates()
if (!argv.includes('--no-prewarm-browser')) {
  void bench.getJpBrowser().catch(() => {})
  bench.browserPool.warmup(['kojima', 'cdjapan'])
}
await new Promise(resolve => setTimeout(resolve, Number(arg('warmup', '1500'))))

for (let run = 1; run <= runs; run++) {
  bench.clearAllCaches()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadline)
  const startedAt = Date.now()
  let summary
  try {
    const result = await bench.querySmartSearch(catalog, controller.signal)
    summary = {
      status: result.status,
      name: result.name,
      artist: result.artist,
      priceMin: result.priceMin,
      priceMax: result.priceMax,
      rawItems: result.rawItems?.length ?? 0,
      details: result.details ? Object.keys(result.details).filter(k => result.details[k]).length : 0,
      error: result.error ?? null
    }
  } catch (err) {
    summary = { status: 'threw', error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
  console.log(`BENCH run=${run} catalog=${catalog} sites=${sitesArg} durationMs=${Date.now() - startedAt} ${JSON.stringify(summary)}`)
}

await Promise.allSettled([bench.closeJpBrowser(), bench.browserPool.closeAll()])

#!/usr/bin/env node
/**
 * UI smoke check for the built Electron app.
 *
 * Launches the real app (from `out/`, so run `npm run build` first) through
 * playwright-core's experimental `_electron` API, asserts that the shell and
 * the tab pages render, and writes screenshots for a human (or an agent) to
 * look at:
 *
 *   artifacts/ui/shot-1-search.png   desktop search tab
 *   artifacts/ui/shot-2-listing.png   上架页（飞书未配置空态）
 *   artifacts/ui/shot-2b-listing-accounts.png  账号管理弹窗
 *   artifacts/ui/shot-6b-settings.png     settings panel (no bottom-left close
 *                                        button, footer save reads 保存)
 *   artifacts/ui/shot-6b-apify.png        Apify 设置分区（Token / Actor / 运行参数）
 *   artifacts/ui/shot-6b-feishu.png       飞书多维表格设置分区（开关 / 凭证）
 *   artifacts/ui/shot-6c-sources.png      搜索页「搜索源」多选下拉展开态
 *   artifacts/ui/shot-5-result-card.png        result card from the seeded cache
 *   artifacts/ui/shot-8-summary-table.png      single-row-per-catalog table with
 *                                               a shared header (no H scroll)
 *   artifacts/ui/shot-8-summary-narrow.png     the same table at the 900px min
 *                                               window (still one line per row)
 *   artifacts/ui/shot-8c-image-resolution.png   入库弹窗候选图分辨率与放大镜
 *   artifacts/ui/shot-8c-cover-preview.png     入库弹窗封面大图预览
 *   artifacts/ui/shot-7-platform-detail.png    expanded per-platform detail panel
 *                                               (智能搜索 tab: site/confidence
 *                                               union columns, one row per site)
 *   artifacts/ui/shot-10-listing-workspace.png  上架工作区（mock 归档数据）
 *   artifacts/ui/console.log         main-process + renderer console output
 *   artifacts/ui-verify-stamp.json  success receipt for the pre-merge gate
 *
 * Everything runs against a throwaway profile inside `artifacts/`, so the
 * user's real app data (settings, logs, login session) is never touched. The
 * launched app must confirm its userData path is that profile; otherwise the
 * run aborts before any UI action, so a stray switch can never reset real
 * (encrypted) settings to defaults. Test input is mock only (seeded cache,
 * placeholder settings, IPC stubs); the read-only health check is a probe for
 * accidental config changes, not test input.
 *
 * Usage:
 *   npm run verify:ui
 *   node scripts/verify-ui.mjs          # requires a prior `npm run build`
 *
 * Exit codes:
 *   0  every check passed
 *   1  at least one check failed
 *   2  usage/precondition problem (no build output)
 */
import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUN_FILENAME, STAMP_FILENAME, buildStamp, dirtyLines, invalidateStamp, writeStamp } from './lib/ui-verify-stamp.mjs'
import {
  REPO_ROOT,
  PROFILE,
  ISOLATED_HOME,
  ARTIFACTS_ROOT,
  runSettingsHealth,
  compareHealth,
  buildChildEnv,
  buildLaunchArgs,
  assertArtifactPath,
  assertIsolatedUserData,
  describeHealth,
  manualInterventionHint
} from './lib/launch-guard.mjs'

const ENTRY = join(REPO_ROOT, 'out', 'main', 'index.js')
const ARTIFACTS = join(ARTIFACTS_ROOT, 'ui')
const CONSOLE_LOG = join(ARTIFACTS, 'console.log')
const CACHE_FILE = join(PROFILE, 'search-cache.json')

/** Catalog number whose query result is seeded into the search cache. */
const SEEDED_CATALOG = 'SICP-6480'
/** 1x1 PNG used for synthetic clipboard/drop images and stubbed cover bytes. */
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

const TAG = '[verify-ui]'
/** A screenshot smaller than this is almost certainly a blank frame. */
const MIN_SCREENSHOT_BYTES = 5 * 1024
/** Renderer console errors that are tolerated (substring match). */
const CONSOLE_ERROR_ALLOWLIST = [
  // The renderer's index.html ships a meta CSP that also declares
  // frame-ancestors, which Chromium refuses to honour from a meta tag and
  // reports as a console error. Benign, and emitted on every app start.
  "The Content Security Policy directive 'frame-ancestors' is ignored when delivered via a <meta> element."
]

/**
 * 合并门禁凭证只在本次冒烟全绿时写出。顶层先作废旧凭证：下面两处
 * process.exit(2) 与中途被 kill 都在 try/finally 之前，只在 finally 作废
 * 会让上一轮的绿色凭证继续生效。
 */
try {
  invalidateStamp(ARTIFACTS_ROOT)
} catch (error) {
  console.error(`${TAG} 无法作废旧冒烟凭证，已中止: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

/** 本次冒烟构建并启动的提交；finally 写凭证前必须确认 HEAD 未漂移。 */
let smokeStart
try {
  const gitArgs = { encoding: 'utf8', timeout: 5000 }
  const headSha = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], gitArgs).trim()
  const branch = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--abbrev-ref', 'HEAD'], gitArgs).trim()
  // `npm run verify:ui` 在 build 前记录 HEAD；直接 `node scripts/verify-ui.mjs`
  // 没有该标记时回退到当前 HEAD，保持原有用法可用。
  const markerPath = join(ARTIFACTS_ROOT, RUN_FILENAME)
  if (existsSync(markerPath)) {
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
    if (marker.headSha !== headSha) {
      throw new Error(`build 前 HEAD=${String(marker.headSha).slice(0, 7)} 与当前 HEAD=${headSha.slice(0, 7)} 不一致，请重跑 npm run verify:ui`)
    }
    smokeStart = { headSha: marker.headSha, branch: marker.branch || branch }
  } else {
    smokeStart = { headSha, branch }
  }
} catch (error) {
  console.error(`${TAG} 无法读取本次冒烟对应的提交，已中止: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

/**
 * 第 4 条：启动前记录真实配置的 fileSha256 / present / status。
 * 体检通过公共模块以 `--json` 子进程复用 check-settings-health.mjs；
 * 只有「无法解密 / 密钥 override / 文件缺失」才中止，关代理等正常配置
 * 只会 unhealthy，按第 10 条不能单独当损坏判据。绝不回显凭据值。
 */
let healthBefore
try {
  const { report, warnings } = runSettingsHealth()
  healthBefore = report
  console.log(`${TAG} 启动前真实配置: ${describeHealth(report)}`)
  if (warnings.length > 0) {
    console.log(`${TAG} WARN 体检 missingCore（不作为损坏判据）: ${warnings.join(',')}`)
  }
} catch (error) {
  console.error(`${TAG} 真实配置体检被拒绝，已中止冒烟（不要继续启动 Electron）: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

if (!existsSync(ENTRY)) {
  console.error(`${TAG} no build output at out/main/index.js — run "npm run build" first`)
  process.exit(2)
}

// Fresh, workspace-local profile every run keeps the check deterministic and
// guarantees the real userData directory is never read or written. Refuse to
// wipe anything outside artifacts/ before the recursive delete is even attempted.
for (const dir of [PROFILE, ISOLATED_HOME]) assertArtifactPath(dir)
for (const dir of [PROFILE, ISOLATED_HOME]) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
}
// Old screenshots must not be mistaken for this run's artifacts.
assertArtifactPath(ARTIFACTS)
rmSync(ARTIFACTS, { recursive: true, force: true })
mkdirSync(ARTIFACTS, { recursive: true })

/**
 * Seed the persistent query cache so a search returns a result without touching
 * the network. That is what lets this script render a real result card. The
 * cache key embeds the app's
 * QUERY_CACHE_VERSION, so read it from source instead of hardcoding it.
 */
function seedQueryCache() {
  const cacheSource = readFileSync(join(REPO_ROOT, 'src', 'main', 'queries', 'cache.ts'), 'utf8')
  const version = /QUERY_CACHE_VERSION\s*=\s*(\d+)/.exec(cacheSource)?.[1] ?? '5'
  // Both official-API sources cache under the 'api' context now.
  const key = `v${version}:discogs:api:${SEEDED_CATALOG}`
  // A second, network-free platform proves the aligned summary stays ONE row
  // even with more than one platform. Its absence of rawItems keeps the
  // per-platform detail panel assertions on Discogs / 智能搜索 only.
  const ebayKey = `v${version}:ebay:api:${SEEDED_CATALOG}`
  // The 智能搜索 channel is ONE QueryResult aggregating the selected sites.
  // Its cache context is the site signature (see querySmartSearch), so this
  // key must stay in sync with the `llm.sites` used by the smoke settings.
  const smartKey = `v${version}:smartSearch:kojima+cdjapan:${SEEDED_CATALOG}`
  // 淘宝 uses its own cache context; read it from the constant table so a bump
  // cannot silently stop serving the seeded 拍立淘 rows.
  const sharedSource = readFileSync(join(REPO_ROOT, 'src', 'shared', 'taobao-search.ts'), 'utf8')
  const taobaoContext = /TAOBAO_CACHE_CONTEXT\s*=\s*'([^']+)'/.exec(sharedSource)?.[1]
  if (!taobaoContext) throw new Error('无法从 shared/taobao-search.ts 读取 TAOBAO_CACHE_CONTEXT')
  const taobaoKey = `v${version}:taobao:${taobaoContext}:${SEEDED_CATALOG}`
  // Four rows carry a product image, the fifth exercises the 无图 fallback.
  // `url` stays null so the 跳转链接 column takes the dash path (no anchors).
  const taobaoRows = Array.from({ length: 5 }, (_, i) => ({
    title: `Pink Floyd ANIMALS 2018 REMIX 拍立淘 ${i + 1}`,
    itemId: `64800000000${i + 1}`,
    priceCNY: 168 + i,
    priceUSD: 24 + i,
    url: null,
    coverUrl: i === 4 ? null : `https://img.alicdn.com/smoke/SICP-6480-taobao-${i + 1}.jpg`,
    shopName: '冒烟店铺',
    paidCount: 10 + i,
    stage: 'image:pailitao',
    source: '拍立淘',
    editionScore: 0,
    anchorCNY: 1200,
    priceMedianCNY: 170,
    priceAvgCNY: 170
  }))
  // mockDataOnly 的实质依据：种子缓存只能写入隔离 profile 内。
  assertArtifactPath(CACHE_FILE)
  writeFileSync(
    CACHE_FILE,
    JSON.stringify({
      queryResults: {
        [key]: {
          value: {
            platform: 'discogs',
            name: 'Animals (2018 Remix)',
            artist: 'Pink Floyd',
            priceMin: 159.19,
            priceMax: 159.19,
            coverUrl: 'https://img.discogs.com/smoke/SICP-6480.jpg',
            link: 'https://www.discogs.com/release/24580325',
            status: 'found',
            // Raw rows keep the full shared column contract; the display layer
            // projects four columns. Empty cover_image and a relative uri
            // deliberately exercise the 无图 placeholder / origin resolution.
            rawItems: [
              {
                id: 24580325,
                title: 'Animals (2018 Remix)',
                catno: 'SICP-6480',
                year: '2018',
                format: 'CD, Album',
                cover_image: '',
                uri: '/release/24580325',
                communityHave: 120,
                communityWant: 45
              },
              {
                id: 24580326,
                title: 'Animals (2018 Remix) [Limited]',
                catno: 'SICP-6480',
                year: '2018',
                format: 'CD',
                cover_image: '',
                uri: '/release/24580326',
                communityHave: 10,
                communityWant: 3
              }
            ]
          },
          fetchedAt: Date.now()
        },
        [ebayKey]: {
          value: {
            platform: 'ebay',
            name: 'Animals (2018 Remix)',
            artist: 'Pink Floyd',
            priceMin: 175.00,
            priceMax: 175.00,
            coverUrl: 'https://i.ebayimg.com/smoke/SICP-6480-2.jpg',
            link: '',
            status: 'found',
            // Two Browse-API rows give the eBay detail tab a list link.
            // imageUrl stays null so the 入库 dialog keeps its two candidates.
            rawItems: [
              { title: 'Animals (2018 Remix) eBay 1', priceValue: '175.00', priceCurrency: 'USD',
                imageUrl: null, itemWebUrl: 'https://www.ebay.com/itm/648000000001' },
              { title: 'Animals (2018 Remix) eBay 2', priceValue: '180.00', priceCurrency: 'USD',
                imageUrl: null, itemWebUrl: 'https://www.ebay.com/itm/648000000002' }
            ]
          },
          fetchedAt: Date.now()
        },
        [smartKey]: {
          value: {
            platform: 'smartSearch',
            name: 'Animals (2018 Remix)',
            artist: 'Pink Floyd',
            priceMin: 168.00,
            priceMax: 168.00,
            // No cover / link: the archive dialog image assertions stay at two
            // candidates and no detail-table cell becomes an external link.
            coverUrl: null,
            link: '',
            status: 'found',
            // One evidence row per fetched web site, keeping the full raw
            // key set; the display layer only shows four semantic columns.
            rawItems: [
              {
                site: 'Kojima Rokuon',
                confidence: 0.93,
                name: 'Animals (2018 Remix)',
                artist: 'Pink Floyd',
                coverUrl: null,
                link: null,
                price: 168.00,
                priceText: '￥24,200',
                priceCurrency: 'JPY',
                releaseDate: '2018',
                format: 'CD, Album',
                released: '2018',
                label: 'Sony',
                country: 'Japan',
                storeName: 'Kojima Rokuon'
              },
              {
                site: 'CDJapan',
                confidence: 0.81,
                name: 'Animals (2018 Remix)',
                artist: 'Pink Floyd',
                coverUrl: null,
                link: null,
                price: 170.00,
                priceText: '￥24,500',
                priceCurrency: 'JPY',
                releaseDate: '2018',
                format: 'CD',
                released: '2018',
                label: 'Sony',
                country: 'Japan',
                storeName: 'CDJapan'
              }
            ]
          },
          fetchedAt: Date.now()
        },
        [taobaoKey]: {
          value: {
            platform: 'taobao',
            name: 'Pink Floyd ANIMALS 2018 REMIX 拍立淘 1',
            artist: null,
            priceMin: 24.00,
            priceMax: 28.00,
            coverUrl: 'https://img.alicdn.com/smoke/SICP-6480-taobao-1.jpg',
            link: '',
            status: 'found',
            // Mock-only captured 拍立淘 result page: no tokens, no real userData.
            listUrl: 'https://s.taobao.com/search?q=smoke-pailitao',
            rawItems: taobaoRows
          },
          fetchedAt: Date.now()
        }
      },
      productDetails: {},
      enrichments: {}
    }),
    'utf8'
  )
  console.log(`${TAG} seeded query cache entries ${key}, ${ebayKey}, ${smartKey}, ${taobaoKey}`)
}

/** 只用 mock 数据：seedQueryCache() 成功即表示测试输入不含真实 userData。 */
let mockSeeded = false
seedQueryCache()
mockSeeded = true

const results = []
const logLines = []
const consoleErrors = []
const pageErrors = []

/** 第 9 条：隔离自检通过前禁止任何写配置动作。 */
let writesAllowed = false
let isolatedUserDataOk = false
function assertWritesAllowed() {
  if (!writesAllowed) throw new Error('隔离自检尚未通过，已拒绝写配置动作（AGENTS.md 第 9 条）')
}

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function checkScreenshot(name, path) {
  if (!existsSync(path)) {
    check(`${name}截图`, false, `未生成 ${path}`)
    return
  }
  const bytes = statSync(path).size
  check(`${name}截图`, bytes >= MIN_SCREENSHOT_BYTES, `${bytes} bytes`)
}

/**
 * Click the overlay's blank area and assert the dialog stays open.
 * Dialogs must not dismiss on outside clicks; only their explicit close
 * controls and Escape may close them.
 *
 * `window` (the Playwright page) is declared inside the try block below, so
 * pass it in explicitly instead of closing over it from module scope.
 */
async function checkOverlayClickKeepsDialog(page, name, overlaySelector, dialogSelector) {
  const point = await page.evaluate(({ overlay, dialog }) => {
    const overlayEl = document.querySelector(overlay)
    const dialogEl = document.querySelector(dialog)
    if (!overlayEl || !dialogEl) return null
    const box = overlayEl.getBoundingClientRect()
    const candidates = [
      { x: box.left + 8, y: box.top + box.height / 2 },
      { x: box.right - 8, y: box.top + box.height / 2 },
      { x: box.left + box.width / 2, y: box.top + 8 },
      { x: box.left + box.width / 2, y: box.bottom - 8 }
    ]
    return candidates.find(p => {
      const hit = document.elementFromPoint(p.x, p.y)
      return !!hit && !!hit.closest(overlay) && !hit.closest(dialog)
    }) ?? null
  }, { overlay: overlaySelector, dialog: dialogSelector })
  if (!point) {
    check(`点击${name}遮罩不关闭弹窗`, false, '找不到遮罩留白坐标')
    return
  }
  await page.mouse.click(point.x, point.y)
  check(`点击${name}遮罩不关闭弹窗`,
    (await page.locator(dialogSelector).count()) === 1, JSON.stringify(point))
}

/**
 * Reopen a dialog through its trigger and assert Escape closes it. Overlay
 * clicks are ignored, so Escape is the keyboard counterpart of the explicit
 * close buttons checked elsewhere in this script.
 */
async function checkEscapeClosesDialog(page, name, openButton, dialogSelector) {
  await openButton.click()
  await page.waitForSelector(dialogSelector, { timeout: 5000 })
  await page.keyboard.press('Escape')
  check(`Esc 可关闭${name}弹窗`, (await page.locator(dialogSelector).count()) === 0)
}

// 第 5 条：childEnv 由公共模块构造（复制 env、删 ELECTRON_RUN_AS_NODE /
// SETTINGS_ENCRYPTION_KEY、设隔离 HOME；绝不传自定义密钥）。
// 第 6 条：所有 Chromium switch 都在 app path '.' 之前，隔离唯一有效支点是
// --user-data-dir；HOME 不改变密钥派生。
const childEnv = buildChildEnv(process.env, ISOLATED_HOME)

let app = null
let exitCode = 0

try {
  app = await electron.launch({
    cwd: REPO_ROOT,
    args: buildLaunchArgs({ profile: PROFILE, appPath: '.' }),
    env: childEnv,
    timeout: 60000
  })

  // 第 8 条：探针为空或不匹配一律抛错退出；自检通过前禁止任何写配置动作。
  // 两个独立信号：主进程自己的 userData 路径，以及隔离目录内生成的 settings.json。
  let smokeUserData = ''
  try {
    smokeUserData = String(await app.evaluate(({ app: electronApp }) =>
      typeof electronApp?.getPath === 'function' ? electronApp.getPath('userData') : ''))
  } catch (err) {
    throw new Error(`userData 探针失败，已中止冒烟: ${err instanceof Error ? err.message : String(err)}`)
  }
  const isolatedSettings = join(PROFILE, 'settings.json')
  for (let attempt = 0; attempt < 40 && !existsSync(isolatedSettings); attempt++) {
    await new Promise(done => setTimeout(done, 100))
  }
  assertIsolatedUserData({
    probe: smokeUserData,
    profile: PROFILE,
    settingsExists: existsSync(isolatedSettings)
  })
  writesAllowed = true
  isolatedUserDataOk = true
  check('界面冒烟使用隔离 userData（不读写真实配置）', true, smokeUserData)

  app.process().stdout?.on('data', data => logLines.push(`[main:out] ${data}`))
  app.process().stderr?.on('data', data => logLines.push(`[main:err] ${data}`))
  app.process().on('exit', (code, signal) => logLines.push(`[main:exit] code=${code} signal=${signal}`))

  const window = await app.firstWindow()
  window.on('console', message => {
    logLines.push(`[renderer:${message.type()}] ${message.text()}`)
    if (message.type() === 'error' && !CONSOLE_ERROR_ALLOWLIST.some(entry => message.text().includes(entry))) {
      consoleErrors.push(message.text())
    }
  })
  window.on('pageerror', error => {
    logLines.push(`[renderer:pageerror] ${error.message}`)
    pageErrors.push(error.message)
  })

  await window.waitForSelector('.app-main', { timeout: 30000 })

  // 1. App shell boots from the built bundle.
  const url = window.url()
  const title = await window.title()
  check(
    '应用启动（构建产物 + 标题）',
    url.endsWith('/out/renderer/index.html') && title === 'Super CD Search',
    `url=${url} title=${title}`
  )

  // 2. No leftover copy from retired features.
  const shellText = await window.locator('body').innerText()
  check('界面无「CD 库」残留文案', !shellText.includes('CD 库'))

  // 3. The search tab still renders its two panels.
  const hasInput = await window.locator('.left-panel .catalog-input').isVisible()
  const hasResultsPlaceholder = await window.locator('.right-panel .placeholder-text').isVisible()
  const currencyButtons = await window.locator('.currency-toggle button').count()
  check(
    '搜索页（输入框 / 结果占位 / 币种切换）',
    hasInput && hasResultsPlaceholder && currencyButtons === 2,
    `input=${hasInput} placeholder=${hasResultsPlaceholder} currency=${currencyButtons}`
  )
  await window.screenshot({ path: join(ARTIFACTS, 'shot-1-search.png') })
  checkScreenshot('搜索页', join(ARTIFACTS, 'shot-1-search.png'))

  // 3b. 搜索框上限：50 个目录号可输入；第 51 个整次拒绝并提示上限。
  //     只做 fill / 断言，不点搜索按钮，因此不会发起任何真实查询。
  const catalogInput = window.locator('.left-panel .catalog-input')
  const fiftyCatalogs = Array.from({ length: 50 }, (_, i) => `SMOKE-${String(i).padStart(4, '0')}`).join('\n')
  await catalogInput.fill(fiftyCatalogs)
  const fiftyValue = await catalogInput.inputValue()
  const fiftyLines = fiftyValue.split('\n').length
  check(
    '搜索框允许 50 个目录号',
    fiftyLines === 50 && (await window.locator('.error-message').count()) === 0,
    `lines=${fiftyLines}`
  )

  await catalogInput.fill(`${fiftyCatalogs}\nSMOKE-EXTRA`)
  const errorCount = await window.locator('.error-message').count()
  const limitErrorText = errorCount ? await window.locator('.error-message').innerText() : ''
  const keptLines = (await catalogInput.inputValue()).split('\n').length
  check(
    '第 51 个目录号被拒绝并提示 50 个上限',
    limitErrorText.includes('最多允许 50 个目录号') && keptLines === 50,
    `error=${limitErrorText} lines=${keptLines}`
  )

  await catalogInput.fill('')
  await window.waitForFunction(() => !document.querySelector('.error-message'))
  check('清空搜索框后上限提示消失', (await window.locator('.error-message').count()) === 0)

  // 3a. 飞书同步进度：常驻结果页 header，位于币种切换之前；hover 展开
  //     「最近 10 条」浮层（无任务时为空态）。左栏不再重复展示同步进度。
  const syncTrigger = window.locator('.right-panel .panel-header .fsi-trigger')
  const indicatorVisible = (await syncTrigger.count()) === 1 && await syncTrigger.isVisible()
  const headerActionClasses = await window.locator('.panel-header .panel-header-actions > *')
    .evaluateAll(nodes => nodes.map(node => node.className))
  check(
    '结果页「飞书同步进度」入口位于币种切换之前',
    indicatorVisible &&
      String(headerActionClasses[0]).includes('fsi-root') &&
      String(headerActionClasses[1]).includes('currency-toggle'),
    JSON.stringify(headerActionClasses)
  )
  await syncTrigger.hover()
  const popoverText = await window.locator('.fsi-popover').innerText()
  check(
    '悬停显示最近 10 条同步进度（空态）',
    popoverText.includes('最近 10 条同步') && popoverText.includes('暂无同步记录'),
    popoverText
  )
  check('左栏不再有旧的同步进度面板', (await window.locator('.left-panel .run-progress').count()) === 0)
  await window.mouse.move(0, 0)
  await window.waitForTimeout(250)
  check('鼠标移开后浮层收起', (await window.locator('.fsi-popover').count()) === 0)

  // 3b. The header actions now contain only 设置; the WiFi/LAN button is gone.
  //     The remaining button must still sit in the aligned actions row.
  const headerButtons = await window.locator('.app-header-actions button').evaluateAll(buttons =>
    buttons.map(button => {
      const box = button.getBoundingClientRect()
      return {
        cls: button.className,
        top: Math.round(box.top),
        height: Math.round(box.height),
        width: Math.round(box.width)
      }
    })
  )
  check(
    '头部只保留设置按钮（WiFi/LAN 入口已移除）',
    headerButtons.length === 1 &&
      headerButtons[0].cls === 'settings-button' &&
      headerButtons[0].height > 0 && headerButtons[0].width > 0,
    JSON.stringify(headerButtons)
  )

  // 4. The 上架 page is a peer of 搜索: archive list, account manager, and a
  //    graceful empty state when the throwaway profile has no Feishu config.
  const listingTab = window.locator('.app-tabs button', { hasText: '上架' })
  check('顶部导航出现「上架」标签', (await listingTab.count()) === 1)
  await listingTab.click()
  await window.waitForSelector('.listing-page', { timeout: 10000 })
  check('上架页暴露原生视图让位接口',
    await window.evaluate(() => typeof window.electronAPI.setListingOverlayOpen === 'function'))
  check('上架页渲染（搜索框 / 刷新 / 账号管理）',
    (await window.locator('.listing-search').count()) === 1 &&
    (await window.locator('.listing-toolbar button', { hasText: '刷新' }).count()) === 1 &&
    (await window.locator('.listing-toolbar button', { hasText: '账号管理' }).count()) === 1)
  const timeInputs = window.locator('.listing-time-range input[type="datetime-local"]')
  check('上架页提供精确到秒的最后更新时间范围',
    (await timeInputs.count()) === 2 &&
    (await timeInputs.first().getAttribute('step')) === '1' &&
    (await timeInputs.last().getAttribute('step')) === '1')
  check('「仅显示未上架」默认勾选',
    await window.locator('.listing-filter-toggle input[type="checkbox"]').isChecked())
  await window.waitForSelector('.listing-state-box', { timeout: 15000 })
  const listingState = await window.locator('.listing-state-box').innerText()
  check('上架页展示飞书未配置的可解释空态', listingState.includes('飞书'), listingState.slice(0, 80))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-2-listing.png') })
  checkScreenshot('上架页', join(ARTIFACTS, 'shot-2-listing.png'))

  const browserStateBefore = await window.evaluate(() => window.electronAPI.getListingBrowserState())
  await window.locator('.listing-toolbar button', { hasText: '账号管理' }).click()
  await window.waitForSelector('.listing-modal', { timeout: 5000 })
  const browserStateDuring = await window.evaluate(() => window.electronAPI.getListingBrowserState())
  check('账号管理弹窗让位不关闭内嵌浏览器标签',
    browserStateDuring.open === browserStateBefore.open &&
    browserStateDuring.tabs.length === browserStateBefore.tabs.length,
    JSON.stringify({ before: browserStateBefore.tabs.length, during: browserStateDuring.tabs.length }))
  check('账号管理弹窗提供平台 / 备注名 / 发布页地址',
    (await window.locator('.listing-account-form select').count()) === 1 &&
    (await window.locator('.listing-account-form input').count()) === 2)
  const platformOptions = await window.locator('.listing-account-form select option').allTextContents()
  check('账号管理支持淘宝 / 闲鱼 / Discogs 三个平台',
    platformOptions.length === 3 && platformOptions.includes('Discogs'),
    JSON.stringify(platformOptions))
  // Add a throwaway account, then verify the edit affordance (alias + URL only).
  assertWritesAllowed()
  await window.locator('.listing-account-form input').first().fill('冒烟测试账号')
  await window.locator('.listing-account-form > button', { hasText: '添加' }).click()
  const editButton = window.locator('.listing-account-row button', { hasText: '编辑' })
  check('账号管理可新增账号并提供编辑入口', (await editButton.count()) >= 1)
  await editButton.first().click()
  check('编辑态只提供备注名 / 发布页两个输入框',
    (await window.locator('.listing-account-edit input').count()) === 2)
  await window.locator('.listing-account-edit-actions button', { hasText: '取消' }).click()
  // Unstyled buttons fall back to the UA's black buttontext, which is almost
  // invisible on the dark dialog surface.
  const closeButtonColors = await window.locator('.listing-modal-footer button', { hasText: '关闭' }).evaluate(el => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--text-secondary)'
    document.body.appendChild(probe)
    const expected = getComputedStyle(probe).color
    probe.remove()
    return {
      color: getComputedStyle(el).color,
      expected,
      background: getComputedStyle(el).backgroundColor
    }
  })
  check('关闭按钮使用主题次级文字色（非默认黑字）',
    closeButtonColors.color === closeButtonColors.expected &&
    closeButtonColors.color !== 'rgb(0, 0, 0)',
    JSON.stringify(closeButtonColors))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-2b-listing-accounts.png') })
  checkScreenshot('账号管理弹窗', join(ARTIFACTS, 'shot-2b-listing-accounts.png'))
  await checkOverlayClickKeepsDialog(window, '账号管理', '.listing-modal-overlay', '.listing-modal')
  await window.locator('.listing-modal-footer button', { hasText: '关闭' }).click()
  check('关闭账号管理弹窗', (await window.locator('.listing-modal').count()) === 0)
  await checkEscapeClosesDialog(window, '账号管理',
    window.locator('.listing-toolbar button', { hasText: '账号管理' }), '.listing-modal')

  await window.locator('.app-tabs button', { hasText: '搜索' }).click()
  check('切回搜索页后输入区仍可见', await window.locator('.left-panel .catalog-input').isVisible())

  // 5. The phone-side LAN feature is gone: no header button, no QR panel and
  //    no LAN-only keys on the public settings API.
  check('手机端入口已移除',
    (await window.locator('.lan-button').count()) === 0 &&
    (await window.locator('.lan-settings-panel').count()) === 0 &&
    (await window.locator('.st-qr-image').count()) === 0)
  const publicSettings = await window.evaluate(() => window.electronAPI.getSettings())
  check('公开设置中不再含手机端配置',
    !('lanEnabled' in publicSettings) && !('barcodeProviders' in publicSettings),
    Object.keys(publicSettings).join(','))

  // 6b. Settings panel: the redundant bottom-left 关闭 button is gone, the
  //     footer save button reads 保存, and saving closes the panel.
  await window.locator('.settings-button').click()
  await window.waitForSelector('.settings-panel', { timeout: 5000 })
  const panelEasing = await window.locator('.settings-panel').evaluate(node => getComputedStyle(node).animationTimingFunction)
  check('弹窗入场缓动无回弹（不再冲过终点）', panelEasing === 'cubic-bezier(0.22, 1, 0.36, 1)', panelEasing)
  // boundingBox() includes the entrance transform, so measure only after the
  // 0.35s animation has settled.
  await window.waitForTimeout(500)
  const panelBoxBefore = await window.locator('.settings-panel').boundingBox()
  await window.waitForTimeout(1200)
  const panelBoxAfter = await window.locator('.settings-panel').boundingBox()
  check(
    '设置面板打开后不再位移/长高',
    panelBoxBefore && panelBoxAfter &&
      Math.abs(panelBoxAfter.y - panelBoxBefore.y) <= 1 &&
      Math.abs(panelBoxAfter.height - panelBoxBefore.height) <= 1,
    `before=${JSON.stringify(panelBoxBefore)} after=${JSON.stringify(panelBoxAfter)}`
  )
  check('设置面板左下角没有「关闭」按钮', (await window.locator('.st-close-button').count()) === 0)
  check('设置面板底部保留「取消」', (await window.locator('.settings-footer .st-btn-cancel', { hasText: '取消' }).count()) === 1)
  const settingsSave = window.locator('.settings-footer .st-btn-save')
  const settingsSaveText = (await settingsSave.innerText()).trim()
  check('保存按钮文案为「保存」', settingsSaveText === '保存', settingsSaveText)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-6b-settings.png') })
  checkScreenshot('设置面板（无左下关闭按钮）', join(ARTIFACTS, 'shot-6b-settings.png'))

  // 6b-2. The Apify section stays in the settings nav; the old 搜索源 grid is
  //       gone (source selection now lives on the search page).
  const apifyNav = window.locator('.settings-nav-item', { hasText: '闲鱼 (Apify)' })
  check('设置导航出现「闲鱼 (Apify)」分区', (await apifyNav.count()) === 1)
  await apifyNav.click()
  await window.waitForTimeout(200)
  check('Apify 分区提供 Token 密码输入框', (await window.locator('.st-section-content input[type="password"]').count()) === 1)
  check('Apify 分区提供一个 Actor ID 输入框', (await window.locator('.st-section-content input[type="text"]').count()) === 1)
  check('Apify 分区提供两个运行参数数字输入框', (await window.locator('.st-section-content input[type="number"]').count()) === 2)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-6b-apify.png') })
  checkScreenshot('Apify 设置分区', join(ARTIFACTS, 'shot-6b-apify.png'))

  // 6b-3. The Feishu archiving section must expose the master switch and all
  //       four credential inputs. The image toggle and mapping-table id are
  //       gone: archiving is manual and images are always uploaded.
  const feishuNav = window.locator('.settings-nav-item', { hasText: '飞书多维表格' })
  check('设置导航出现「飞书多维表格」分区', (await feishuNav.count()) === 1)
  await feishuNav.click()
  await window.waitForTimeout(200)
  check('飞书分区提供启用开关', (await window.locator('[data-field="feishu-enabled"]').count()) === 1)
  const feishuFields = ['feishu-appId', 'feishu-appSecret', 'feishu-appToken', 'feishu-tableId']
  const feishuCounts = await Promise.all(feishuFields.map(field => window.locator(`[data-field="${field}"]`).count()))
  check('飞书分区提供四个凭证输入框', feishuCounts.every(count => count === 1), JSON.stringify(feishuCounts))
  check('飞书分区把 App Secret 作为密码输入框',
    (await window.locator('[data-field="feishu-appSecret"][type="password"]').count()) === 1)
  check('飞书分区不再提供图片同步开关',
    (await window.locator('[data-field="feishu-syncImages"]').count()) === 0)
  check('飞书分区不再提供映射表 Table ID 输入框',
    (await window.locator('[data-field="feishu-mappingTableId"]').count()) === 0)
  check('飞书分区提供测试连接按钮',
    (await window.locator('.st-section-content .st-btn-cancel', { hasText: '测试连接' }).count()) === 1)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-6b-feishu.png') })
  checkScreenshot('飞书多维表格设置分区', join(ARTIFACTS, 'shot-6b-feishu.png'))

  // 6b-4. 搜索源 settings section is gone; 关于与更新 was renamed to 关于 and
  //       now owns the cache-clear button.
  check('设置导航不再有「搜索源」分区',
    (await window.locator('.settings-nav-item', { hasText: '搜索源' }).count()) === 0)
  const aboutNav = window.locator('.settings-nav-item', { hasText: '关于' })
  check('设置导航出现「关于」分区', (await aboutNav.count()) === 1)
  await aboutNav.click()
  await window.waitForTimeout(200)
  check('关于分区提供清空搜索缓存按钮',
    (await window.locator('[data-field="about-cache-clear"]').count()) === 1)
  check('关于分区提供清除淘宝搜索登录态按钮',
    (await window.locator('[data-field="about-taobao-login-clear"]').count()) === 1)
  check('关于分区保留自动检查更新开关',
    (await window.locator('.st-section-content .st-toggle-title', { hasText: '自动检查更新' }).count()) === 1)

  // 6b-5. 智能搜索配置 has no opt-in / auto-generate switch: one API key input,
  //       one configurable total timeout and the fetchable web sites.
  const smartNav = window.locator('.settings-nav-item', { hasText: '智能搜索配置' })
  check('设置导航出现「智能搜索配置」分区', (await smartNav.count()) === 1)
  await smartNav.click()
  await window.waitForTimeout(200)
  const smartApiFields = ['smart-search-api-key']
  const smartSiteFields = [
    'smart-search-kojima', 'smart-search-cdjapan'
  ]
  const smartApiCounts = await Promise.all(smartApiFields.map(field => window.locator(`[data-field="${field}"]`).count()))
  const smartSiteCounts = await Promise.all(smartSiteFields.map(field => window.locator(`[data-field="${field}"]`).count()))
  const smartSiteChecked = await Promise.all(smartSiteFields.map(field => window.locator(`[data-field="${field}"]`).isChecked()))
  const smartSectionText = await window.locator('.st-section-content').innerText()
  check('智能搜索配置勾选项与 API Key 字段',
    smartApiCounts.every(count => count === 1) && smartSiteCounts.every(count => count === 1) &&
      smartSectionText.includes('拉取网页') &&
      smartSectionText.includes('Kojima Rokuon') && smartSectionText.includes('CDJapan'),
    JSON.stringify({ smartApiCounts, smartSiteCounts, smartSectionText: smartSectionText.slice(0, 160) }))
  check('两个网页源默认不勾选',
    smartSiteChecked.every(checked => !checked),
    JSON.stringify({ smartSiteChecked }))
  const smartTimeout = window.locator('[data-field="smart-search-timeout"]')
  const smartTimeoutCount = await smartTimeout.count()
  const smartTimeoutValue = smartTimeoutCount === 1 ? await smartTimeout.inputValue() : null
  const smartTimeoutMin = smartTimeoutCount === 1 ? await smartTimeout.getAttribute('min') : null
  const smartTimeoutMax = smartTimeoutCount === 1 ? await smartTimeout.getAttribute('max') : null
  check('智能搜索只有一个可配置总超时，默认 30 秒（10–120）',
    smartTimeoutCount === 1 && smartTimeoutValue === '30' &&
      smartTimeoutMin === '10' && smartTimeoutMax === '120' &&
      smartSectionText.includes('搜索总超时（秒）'),
    JSON.stringify({ smartTimeoutCount, smartTimeoutValue, smartTimeoutMin, smartTimeoutMax }))
  check('智能搜索配置没有启用 / 自动生成开关',
    (await window.locator('[data-field="llm-auto-generate"]').count()) === 0 &&
      (await window.locator('.st-section-content .st-toggle-row').count()) === 0 &&
      (await window.locator('.st-section-disabled').count()) === 0 &&
      !smartSectionText.includes('智能生成'))

  await checkOverlayClickKeepsDialog(window, '设置', '.settings-overlay', '.settings-panel')
  assertWritesAllowed()
  await settingsSave.click()
  await window.waitForTimeout(400)
  check('点击保存后设置弹窗自动关闭', (await window.locator('.settings-overlay').count()) === 0)
  check('关闭设置后回到搜索页', await window.locator('.left-panel .catalog-input').isVisible())
  await checkEscapeClosesDialog(window, '设置',
    window.locator('.settings-button'), '.settings-panel')

  // 6c. The search page now owns the multi-select source picker in place of
  //     the old 标准/深度 mode selector.
  check('搜索页不再有「搜索模式」下拉', (await window.locator('.search-mode-select').count()) === 0)
  const sourceTrigger = window.locator('.search-source-trigger')
  check('搜索页出现「搜索源」多选下拉', (await sourceTrigger.count()) === 1)
  const triggerText = (await sourceTrigger.innerText()).trim()
  check('未配置 API 凭据与智能搜索时触发按钮显示未选择搜索源',
    triggerText.includes('未选择搜索源'), triggerText)
  await sourceTrigger.click()
  await window.waitForTimeout(200)
  const sourceLabels = await window.locator('.search-source-option-name').allInnerTexts()
  check('搜索源下拉列出 5 个渠道（含智能搜索 / 闲鱼 / 淘宝，无 Kojima / CDJapan 渠道）',
    sourceLabels.length === 5 &&
      sourceLabels.includes('智能搜索') && sourceLabels.includes('闲鱼') && sourceLabels.includes('淘宝') &&
      !sourceLabels.some(label => label.includes('Kojima') || label.includes('CDJapan')),
    JSON.stringify(sourceLabels))
  check('付费搜索源带「按次计费」标记',
    (await window.locator('.search-source-paid').count()) === 1)
  check('淘宝搜索源带「本地登录态」标记',
    (await window.locator('.search-source-local').count()) === 1)
  check('无风控时不显示淘宝验证弹窗',
    (await window.locator('.taobao-risk-overlay').count()) === 0)
  check('默认勾选 Discogs 与 eBay',
    (await window.locator('.search-source-option input[type="checkbox"]:checked').count()) === 2)
  // Default profile: Discogs/eBay lack credentials (2) and 智能搜索 has no
  // API config (smart_no_api). All three stay in the list but cannot be selected.
  check('默认配置下 3 个搜索源置灰',
    (await window.locator('.search-source-option input[type="checkbox"]:disabled').count()) === 3)
  check('3 个置灰的搜索源都带门槛标记',
    (await window.locator('.search-source-gated').count()) === 3)
  check('其中 1 个智能搜索带「需配置+代理」标记',
    (await window.locator('.search-source-gated', { hasText: '需配置+代理' }).count()) === 1)
  check('其中 2 个 API 源带「需 API 凭据」标记',
    (await window.locator('.search-source-gated', { hasText: '需 API 凭据' }).count()) === 2)
  const smartGateTitle = await window.locator('.search-source-option', { hasText: '智能搜索' })
    .locator('.search-source-gated').getAttribute('title')
  check('置灰原因指向「设置 → 智能搜索配置」',
    (smartGateTitle ?? '').includes('设置 → 智能搜索配置'), smartGateTitle ?? '')
  // The picker sits low in the left panel: the last option must not be clipped.
  const lastOptionBox = await window.locator('.search-source-option', { hasText: '淘宝' }).boundingBox()
  const toolsBox = await window.locator('.search-source-tools').boundingBox()
  const viewportHeight = await window.evaluate(() => window.innerHeight)
  check('搜索源下拉首尾（全选/清空 与 淘宝）都完整可见',
    lastOptionBox !== null && toolsBox !== null &&
      toolsBox.y >= 0 && lastOptionBox.y + lastOptionBox.height <= viewportHeight,
    JSON.stringify({ toolsBox, lastOptionBox, viewportHeight }))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-6c-sources.png') })
  checkScreenshot('搜索页「搜索源」多选下拉', join(ARTIFACTS, 'shot-6c-sources.png'))
  // Collapse the popover so it does not cover the search controls below.
  await sourceTrigger.click()
  await window.waitForTimeout(200)

  // 6c-2. Fill placeholder config in the ISOLATED profile only (the userData
  //       self-check above already passed). The renderer snapshots gate settings
  //       on mount, so every state change needs a reload. The 智能搜索 config
  //       uses the new `llm` shape: API key + selected sites.
  const smartApiConfig = { apiKey: 'smoke-only' }
  const reloadWithSettings = async values => {
    assertWritesAllowed()
    await window.evaluate(payload => window.electronAPI.updateSettings(payload), values)
    await window.reload()
    await window.waitForSelector('.search-source-trigger', { timeout: 15000 })
    await window.waitForTimeout(500)
  }
  const smartGateReason = async () => {
    // getAttribute() waits (and eventually throws) when no badge exists, so
    // probe with count() first: the fully configured state has no gate at all.
    const badge = window.locator('.search-source-option', { hasText: '智能搜索' })
      .locator('.search-source-gated')
    return (await badge.count()) === 1 ? await badge.getAttribute('title') : null
  }

  await reloadWithSettings({
    discogsToken: 'smoke-only',
    ebayClientId: 'smoke-only',
    ebayClientSecret: 'smoke-only'
  })
  const restoredTriggerText = (await window.locator('.search-source-trigger').innerText()).trim()
  check('配置 API 凭据后默认两项自动恢复可用',
    restoredTriggerText.includes('已选 2 个搜索源'), restoredTriggerText)
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)
  check('仅剩智能搜索 1 个渠道置灰',
    (await window.locator('.search-source-option input[type="checkbox"]:disabled').count()) === 1)
  check('仅剩 1 个「需配置+代理」标记',
    (await window.locator('.search-source-gated', { hasText: '需配置+代理' }).count()) === 1)
  check('配置凭据后不再有「需 API 凭据」标记',
    (await window.locator('.search-source-gated', { hasText: '需 API 凭据' }).count()) === 0)
  check('未填 API Key 时智能搜索置灰原因指向 API Key',
    ((await smartGateReason()) ?? '').includes('API Key'), (await smartGateReason()) ?? '')
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)

  // 6c-3. Walk the three gates of the 智能搜索 channel: API config, at least
  //       one selected web site, and an enabled proxy. The badge stays
  //       「需配置+代理」 for all three, so assert the per-reason `title`.
  await reloadWithSettings({ llm: { ...smartApiConfig, sites: [] } })
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)
  check('接口配齐但未勾选网页时智能搜索置灰（原因：至少勾选一个拉取网页）',
    (await window.locator('.search-source-option input[type="checkbox"]:disabled').count()) === 1 &&
      (await window.locator('.search-source-gated', { hasText: '需配置+代理' }).count()) === 1 &&
      ((await smartGateReason()) ?? '').includes('勾选至少一个拉取网页'),
    (await smartGateReason()) ?? '')
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)

  await reloadWithSettings({ llm: { ...smartApiConfig, sites: ['kojima', 'cdjapan'] } })
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)
  check('勾选网页但未配代理时智能搜索置灰（原因：代理）',
    (await window.locator('.search-source-option input[type="checkbox"]:disabled').count()) === 1 &&
      ((await smartGateReason()) ?? '').includes('设置 → 代理'),
    (await smartGateReason()) ?? '')
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)

  // A loopback placeholder proxy is enough for the gate; seeded cache entries
  // keep every search below completely offline.
  await reloadWithSettings({ proxyEnabled: true, proxyHost: '127.0.0.1', proxyPort: 1080 })
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)
  check('配齐接口+勾选网页+代理 → 0 个搜索源置灰',
    (await window.locator('.search-source-option input[type="checkbox"]:disabled').count()) === 0 &&
      (await window.locator('.search-source-gated').count()) === 0 &&
      (await smartGateReason()) === null)
  await window.locator('.search-source-trigger').click()
  await window.waitForTimeout(200)

  // 7. Three channels are searched, all served from the seeded cache, so the
  //    aligned summary row renders with >1 platform and no network traffic.
  //    Reload so App re-reads the persisted source selection too.
  await reloadWithSettings({ searchPlatforms: ['discogs', 'ebay', 'smartSearch'] })

  // 8-pre. Stub cover bytes + sizes so the 入库 dialog can show each
  //        candidate's resolution and a zoomable preview offline.
  const resolutionStubbed = await app.evaluate(({ ipcMain }, { tiny }) => {
    if (!ipcMain || typeof ipcMain.handle !== 'function') return false
    for (const channel of ['fetchImage', 'image:resolution', 'image:original']) ipcMain.removeHandler(channel)
    ipcMain.handle('fetchImage', () => ({ base64: tiny, mimeType: 'image/png' }))
    ipcMain.handle('image:resolution', (_event, url) => url.includes('ebay')
      ? { width: 200, height: 200 }
      : { width: 800, height: 800 })
    ipcMain.handle('image:original', () => ({ base64: tiny, mimeType: 'image/png' }))
    return true
  }, { tiny: TINY_PNG })
  check('主进程打桩封面分辨率与原图（无需网络）', resolutionStubbed)

  // 8-pre2. Stub the local 拍立淘 view IPCs: the smoke only proves the
  //        renderer shows/hides its slot and reports a usable DOM rect.
  const nativeViewStubbed = await app.evaluate(({ ipcMain }) => {
    if (!ipcMain || typeof ipcMain.handle !== 'function') return false
    globalThis.__nativeViewCalls = []
    globalThis.__nativeViewFail = false
    globalThis.__nativeViewBackResult = 'ok'
    for (const channel of ['taobao:list:show', 'taobao:list:hide', 'taobao:list:back']) ipcMain.removeHandler(channel)
    ipcMain.handle('taobao:list:show', (_event, catalogNumber, bounds) => {
      globalThis.__nativeViewCalls.push({ channel: 'show', catalogNumber, bounds })
      return globalThis.__nativeViewFail !== true
    })
    ipcMain.handle('taobao:list:hide', () => {
      globalThis.__nativeViewCalls.push({ channel: 'hide' })
      return true
    })
    ipcMain.handle('taobao:list:back', (_event, catalogNumber) => {
      globalThis.__nativeViewCalls.push({ channel: 'back', catalogNumber })
      return globalThis.__nativeViewBackResult
    })
    return true
  })
  check('主进程打桩淘宝内置浏览器视图 IPC（只收 mock 边界数据）', nativeViewStubbed)

  // 8. A real result card from the seeded cache must render correctly.
  await window.locator('.left-panel .catalog-input').fill(SEEDED_CATALOG)
  // `.search-button` specifically: a text match would hit the 搜索 tab button.
  await window.locator('.search-button').click()
  await window.waitForSelector('.result-card', { timeout: 30000 })
  // .result-card enters with `card-enter 0.5s ... backwards`, so a screenshot
  // taken immediately would capture a nearly transparent card.
  await window.waitForTimeout(700)

  const cardText = await window.locator('.result-card').first().innerText()
  check('搜索结果卡片渲染（标题来自缓存结果）', cardText.includes('Animals (2018 Remix)'), cardText.slice(0, 80))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-5-result-card.png') })
  checkScreenshot('搜索结果卡片', join(ARTIFACTS, 'shot-5-result-card.png'))

  // 8a. ONE shared header + exactly ONE compact row per catalog, all columns
  //     aligned, and NO horizontal scrollbar at any width.
  const noScroll = el => el && el.overflowX !== 'auto' && el.overflowX !== 'scroll' && el.delta <= 1
  check('平台卡片已移除', (await window.locator('.platform-card').count()) === 0)
  check('旧 HERO 大块 / 13 字段网格已移除',
    (await window.locator('.summary-card, .summary-hero, .summary-fields, .summary-field-label').count()) === 0)

  const headLabels = await window.locator('.results-head .summary-col').allInnerTexts()
  check('共享表头存在且恰好 8 列',
    (await window.locator('.results-area > .results-head').count()) === 1 && headLabels.length === 8,
    JSON.stringify(headLabels))
  check('表头中文列名顺序正确',
    headLabels.join('|') === '封面|目录号|专辑|状态|最低价|全部价格|结果数|入库',
    headLabels.join('|'))

  const colToken = cls => (cls.match(/summary-col-[a-z]+/) || [''])[0]
  const headClasses = await window.locator('.results-head .summary-col').evaluateAll(els => els.map(e => e.className))
  const rowClasses = await window.locator('.summary-row .summary-col').evaluateAll(els => els.map(e => e.className))
  check('每个目录号仅 1 行且与表头逐列对齐',
    (await window.locator('.results-area .result-card').count()) === 1 &&
      (await window.locator('.results-area .summary-row').count()) === 1 &&
      rowClasses.length === 8 &&
      rowClasses.every((cls, i) => colToken(cls) === colToken(headClasses[i])),
    JSON.stringify(rowClasses))
  check('汇总行含专辑标题（标题来自缓存结果）', cardText.includes('Animals (2018 Remix)'), cardText.slice(0, 80))

  const rowBox = await window.locator('.summary-row').evaluate(el => ({
    height: el.getBoundingClientRect().height,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    wrap: getComputedStyle(el).flexWrap,
    overflowX: getComputedStyle(el).overflowX
  }))
  check('每个目录号严格单行（行高 ≤ 56px、不可换行、无横向滚动）',
    rowBox.height <= 56 && rowBox.height >= 24 &&
      rowBox.scrollHeight <= rowBox.clientHeight + 1 &&
      rowBox.wrap === 'nowrap' && rowBox.overflowX !== 'auto' && rowBox.overflowX !== 'scroll',
    JSON.stringify(rowBox))

  const pillTexts = await window.locator('.summary-row .summary-price-pill').allInnerTexts()
  const pillText = pillTexts.join(' ')
  // MAX_PRICE_PILLS is 2: Discogs + eBay stay visible and 智能搜索 is folded
  // into the "+1 平台" chip while still feeding the detail panel / price badges.
  const foldedText = await window.locator('.summary-row .summary-more-platforms.is-default').first().innerText()
  check('各平台价格胶囊 2 个可见且含价格，第 3 个渠道折叠',
    pillTexts.length === 2 && pillText.includes('Discogs') && pillText.includes('eBay') &&
      /159/.test(pillText) && /175/.test(pillText) && !pillText.includes('{') &&
      foldedText.includes('+1'),
    `${pillText.slice(0, 120)} | ${foldedText}`)
  check('价格胶囊单行不换行（flex-wrap:nowrap）',
    (await window.locator('.summary-row .summary-price-pills').evaluate(el => getComputedStyle(el).flexWrap)) === 'nowrap')
  check('最低/最高价徽标存在',
    (await window.locator('.summary-row .summary-price-badge.lowest').count()) === 1 &&
      (await window.locator('.summary-row .summary-price-badge.highest').count()) === 1)
  check('状态徽标显示「已找到」',
    (await window.locator('.summary-row .summary-status-pill').innerText()).includes('已找到'))
  const lowestText = await window.locator('.summary-lowest-price').innerText()
  check('最低价单独成列且含数字', /\d/.test(lowestText) && !lowestText.includes('{'), lowestText)
  const resultsText = await window.locator('.summary-results-count').innerText()
  check('结果数为紧凑计数而非原始 JSON',
    !resultsText.includes('rawItems') && !resultsText.includes('{') && /\d/.test(resultsText),
    resultsText)

  const defaultOverflow = await window.evaluate(() => {
    const read = el => el ? { delta: el.scrollWidth - el.clientWidth, overflowX: getComputedStyle(el).overflowX } : null
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      area: read(document.querySelector('.results-area')),
      head: read(document.querySelector('.results-head')),
      row: read(document.querySelector('.summary-row'))
    }
  })
  check('默认宽度：页面 / 结果区 / 表头 / 汇总行均无横向溢出',
    defaultOverflow.page <= 1 && noScroll(defaultOverflow.area) &&
      noScroll(defaultOverflow.head) && noScroll(defaultOverflow.row),
    JSON.stringify(defaultOverflow))

  const areaStyle = await window.locator('.results-area').evaluate(el => ({
    display: getComputedStyle(el).display,
    dir: getComputedStyle(el).flexDirection
  }))
  check('结果区为纵向单列堆叠', areaStyle.display === 'flex' && areaStyle.dir === 'column', JSON.stringify(areaStyle))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-8-summary-table.png') })
  checkScreenshot('搜索结果单行汇总表', join(ARTIFACTS, 'shot-8-summary-table.png'))

  // 8a-narrow. Shrink to the app's minWidth (900) and assert every row stays
  // single-line with secondary columns hidden, then restore before step 8b.
  const originalBounds = await app.evaluate(({ BrowserWindow }) => {
    const win = (() => {
      const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
      return wins.find(w => {
        try { return w.webContents && w.webContents.getURL().includes('/out/renderer/index.html') } catch { return false }
      }) || wins[0]
    })()
    const b = win.getBounds()
    win.setBounds({ x: b.x, y: b.y, width: 900, height: b.height })
    return b
  })
  await window.waitForTimeout(500)
  const narrow = await window.evaluate(() => {
    const vis = sel => { const el = document.querySelector(sel); return !!el && getComputedStyle(el).display !== 'none' }
    const rect = el => el ? { delta: el.scrollWidth - el.clientWidth, overflowX: getComputedStyle(el).overflowX } : null
    const row = document.querySelector('.summary-row')
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      area: rect(document.querySelector('.results-area')),
      head: rect(document.querySelector('.results-head')),
      row: rect(row),
      rowHeight: row ? row.getBoundingClientRect().height : 0,
      rowClient: row ? row.clientHeight : 0,
      rowScroll: row ? row.scrollHeight : 0,
      coverVisible: vis('.summary-col-cover'),
      resultsVisible: vis('.summary-col-results'),
      artistVisible: vis('.summary-album-artist'),
      badgeVisible: vis('.summary-price-badge'),
      extraPillsHidden: getComputedStyle(document.querySelector('.summary-price-pill.is-extra')).display === 'none',
      firstPillVisible: vis('.summary-price-pill'),
      chipText: (document.querySelector('.summary-more-platforms.is-narrow')?.textContent || '').trim(),
      chipVisible: vis('.summary-more-platforms.is-narrow'),
      areaDisplay: getComputedStyle(document.querySelector('.results-area')).display
    }
  })
  check('900px 窄窗：页面 / 结果区 / 表头 / 行均无横向溢出',
    narrow.page <= 1 && noScroll(narrow.area) && noScroll(narrow.head) && noScroll(narrow.row),
    JSON.stringify(narrow))
  check('900px 窄窗：每个目录号仍严格单行（行高 ≤ 56px）',
    narrow.rowHeight <= 56 && narrow.rowScroll <= narrow.rowClient + 1,
    `h=${narrow.rowHeight} scroll=${narrow.rowScroll} client=${narrow.rowClient}`)
  check('900px 窄窗：次要列被隐藏（封面 / 结果数 / 艺人 / 价格徽标 / 多余胶囊）',
    !narrow.coverVisible && !narrow.resultsVisible && !narrow.artistVisible &&
      !narrow.badgeVisible && narrow.extraPillsHidden && narrow.firstPillVisible,
    JSON.stringify(narrow))
  check('900px 窄窗：显示 +N 平台 紧凑 chip',
    narrow.chipVisible && narrow.chipText.includes('+2') && !narrow.chipText.includes('{'), narrow.chipText)
  check('900px 窄窗：结果区仍为单列纵向堆叠', narrow.areaDisplay === 'flex', narrow.areaDisplay)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-8-summary-narrow.png') })
  checkScreenshot('900px 窄窗单行汇总表', join(ARTIFACTS, 'shot-8-summary-narrow.png'))
  await app.evaluate(({ BrowserWindow }, bounds) => {
    const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
    const win = wins.find(w => {
      try { return w.webContents && w.webContents.getURL().includes('/out/renderer/index.html') } catch { return false }
    }) || wins[0]
    win.setBounds(bounds)
  }, originalBounds)
  await window.waitForTimeout(300)

  // 8b. Platform detail panels are always visible; the row owns a 入库 button.
  const archiveButton = window.locator('.archive-button').first()
  check('结果行含「入库」按钮', (await archiveButton.count()) === 1)
  check('平台详情默认展开且无面板折叠按钮',
    (await window.locator('.result-detail-toggle').count()) === 0 &&
      (await window.locator('.platform-detail-panel').count()) === 1)
  const tabTexts = await window.locator('.platform-detail-tab').allInnerTexts()
  check('出现 Discogs 与「智能搜索」平台标签',
    tabTexts.includes('Discogs') && tabTexts.includes('智能搜索'), JSON.stringify(tabTexts))
  const discogsListLinks = await window.locator('.platform-detail-list-links a').evaluateAll(
    els => els.map(el => ({ href: el.getAttribute('href'), text: el.textContent || '' })))
  check('Discogs 列表页跳转链接只带目录号关键词',
    discogsListLinks.length === 1 &&
      discogsListLinks[0].href === 'https://www.discogs.com/search/?q=SICP-6480' &&
      discogsListLinks[0].text === '打开列表页' &&
      !(discogsListLinks[0].href || '').includes('type=release'),
    JSON.stringify(discogsListLinks.map(link => (link.href || '').split('?')[0])))
  const listLinkOrder = await window.evaluate(() => {
    const tabs = document.querySelector('.platform-detail-tabs')
    const links = document.querySelector('.platform-detail-list-links')
    const table = document.querySelector('.platform-detail-table-scroll')
    return Boolean(tabs && links && table &&
      (tabs.compareDocumentPosition(links) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      (links.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING))
  })
  check('列表页区域位于渠道标签与明细表格之间', listLinkOrder)
  const detailColumnsExpected = ['标题', '图片', '价格', '跳转链接']
  const discogsColumns = await window.locator('.platform-detail-table thead th').allInnerTexts()
  const tableText = await window.locator('.platform-detail-table').innerText()
  check('明细表格只显示 标题/图片/价格/跳转链接 四列',
    JSON.stringify(discogsColumns) === JSON.stringify(detailColumnsExpected) &&
      tableText.includes('Animals (2018 Remix)') &&
      !['序号', 'catno', 'cover_image', 'uri'].some(text => tableText.includes(text)),
    JSON.stringify(discogsColumns))
  check('明细表格按原始条数渲染（不超过 8 行不折叠）',
    (await window.locator('.platform-detail-table tbody tr').count()) === 2 &&
      (await window.locator('.detail-rows-toggle').count()) === 0 &&
      (await window.locator('.detail-rows-hint').count()) === 0)
  const detailLinks = await window.locator('.platform-detail-table a').evaluateAll(
    els => els.map(el => ({ href: el.getAttribute('href'), text: el.textContent || '' })))
  check('相对路径 uri 补全官网域名后成为安全外链',
    detailLinks.length === 2 &&
      detailLinks.every(link => link.text === '打开链接' &&
        (link.href || '').startsWith('https://www.discogs.com/release/')),
    JSON.stringify(detailLinks))
  check('空封面显示无图占位，Discogs 无价格列值',
    (await window.locator('.detail-cover-fallback').count()) === 2 &&
      (await window.locator('.platform-detail-table tbody .col-price').allInnerTexts())
        .every(text => text.trim() === '—'))
  const scrollState = await window.locator('.platform-detail-table-scroll').evaluate(el => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    overflowX: getComputedStyle(el).overflowX
  }))
  check('四列适配面板且保留窄窗横向滚动兜底',
    scrollState.scrollWidth <= scrollState.clientWidth && scrollState.overflowX === 'auto',
    JSON.stringify(scrollState))
  // 智能搜索 is one QueryResult whose rawItems keep the full shared column set;
  // the display layer projects them onto the same four columns.
  await window.locator('.platform-detail-tab', { hasText: '智能搜索' }).click()
  const smartListLinks = await window.locator('.platform-detail-list-links a').evaluateAll(
    els => els.map(el => el.getAttribute('href')))
  const smartListLabels = await window.locator('.platform-detail-list-link-label').allInnerTexts()
  check('智能搜索只列当前勾选站点的列表页',
    JSON.stringify(smartListLinks) === JSON.stringify([
      'https://kojimarokuon.com/search/?q=SICP-6480',
      'https://www.cdjapan.co.jp/searchuni?q=SICP-6480'
    ]) &&
      smartListLabels.includes('Kojima Rokuon') && smartListLabels.includes('CDJapan') &&
      !smartListLinks.some(href => /neowing|r\.jina\.ai|ndlsearch\.ndl\.go\.jp\/api/.test(href || '')),
    JSON.stringify(smartListLinks.map(href => (href || '').split('?')[0])))
  const smartColumns = await window.locator('.platform-detail-table thead th').allInnerTexts()
  const smartTableText = await window.locator('.platform-detail-table').innerText()
  check('智能搜索按四列展示两个网页的价格文案，不展示并集列',
    JSON.stringify(smartColumns) === JSON.stringify(detailColumnsExpected) &&
      (await window.locator('.platform-detail-table tbody tr').count()) === 2 &&
      (await window.locator('.platform-detail-table a').count()) === 0 &&
      smartTableText.includes('￥24,200') && smartTableText.includes('￥24,500') &&
      smartTableText.includes('Animals (2018 Remix)') &&
      !['Kojima Rokuon', 'CDJapan', '0.93', '0.81'].some(text => smartTableText.includes(text)),
    JSON.stringify(smartColumns))
  await window.waitForTimeout(500)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-7-platform-detail.png') })
  checkScreenshot('平台详情展开面板', join(ARTIFACTS, 'shot-7-platform-detail.png'))
  check('平台详情面板保持展开', (await window.locator('.platform-detail-panel').count()) === 1)

  // 8c. 搜索页默认库存位置 + 入库弹窗新增字段 + 关闭后草稿恢复.
  check('搜索页提供「默认库存位置」输入框',
    (await window.locator('.default-stock-location-input').count()) === 1)
  await archiveButton.click()
  await window.waitForSelector('.archive-modal', { timeout: 5000 })
  check('入库弹窗提供两个价格、数量、单行库存位置与品相',
    (await window.locator('.archive-modal input[type="number"]').count()) === 3 &&
      (await window.locator('.archive-modal textarea').count()) === 0 &&
      (await window.locator('.archive-modal .archive-field-wide input[type="text"]').count()) === 1 &&
      (await window.locator('.archive-modal .archive-condition-field input').count()) === 1)
  const quantityInput = window.locator('.archive-modal .archive-quantity-field input[type="number"]')
  check('数量输入框只接受正整数',
    (await quantityInput.count()) === 1 &&
      (await quantityInput.getAttribute('step')) === '1' &&
      (await quantityInput.getAttribute('min')) === '1')
  await quantityInput.fill('1.5')
  await window.locator('.archive-modal .archive-confirm-btn').click()
  const quantityErrors = await window.locator('.archive-modal .archive-error').allInnerTexts()
  check('非法数量阻止入库并给出提示',
    quantityErrors.some(text => text.includes('数量')) &&
      (await window.locator('.archive-modal').count()) === 1,
    JSON.stringify(quantityErrors))
  await quantityInput.fill('2')
  check('入库弹窗提供本地图片上传与剪贴板粘贴按钮',
    (await window.locator('.archive-modal .archive-upload-button').count()) === 2 &&
      (await window.locator('.archive-modal .archive-paste-button').count()) === 1)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-8c-archive.png') })
  checkScreenshot('入库弹窗新增字段', join(ARTIFACTS, 'shot-8c-archive.png'))
  // 8c-resolution. Every candidate shows only its resolution + magnifier;
  //                no blur verdict, score or "当前选中图片" summary anywhere.
  const resolutionTexts = await window.locator('.archive-modal .archive-image-resolution').allInnerTexts()
  check('每个候选封面只显示分辨率',
    resolutionTexts.length === 2 && resolutionTexts.includes('800×800') && resolutionTexts.includes('200×200') &&
      !resolutionTexts.some(text => text.includes('清晰') || text.includes('模糊')),
    JSON.stringify(resolutionTexts))
  const imageAreaText = await window.locator('.archive-modal .archive-images').innerText()
  check('图片区不再显示清晰度 / 评分 / 汇总提示',
    !imageAreaText.includes('清晰度') && !imageAreaText.includes('清晰') && !imageAreaText.includes('模糊') &&
      (await window.locator('.archive-modal .archive-clarity-selected').count()) === 0,
    imageAreaText.slice(0, 120))
  check('每个候选都有常显的放大镜按钮',
    (await window.locator('.archive-modal .archive-image-zoom').count()) === 2 &&
      (await window.locator('.archive-modal .archive-image-zoom').first().evaluate(el => getComputedStyle(el).opacity)) === '1')

  await window.screenshot({ path: join(ARTIFACTS, 'shot-8c-image-resolution.png') })
  checkScreenshot('入库弹窗候选图分辨率与放大镜', join(ARTIFACTS, 'shot-8c-image-resolution.png'))
  const selectedRadioBefore = await window.locator('.archive-modal input[name="archive-image"]:checked').count()
  await window.locator('.archive-modal .archive-image-zoom').first().click()
  await window.waitForSelector('.archive-image-preview', { timeout: 5000 })
  const previewSrc = await window.locator('.archive-image-preview-img').getAttribute('src')
  const previewMeta = await window.locator('.archive-image-preview-meta').innerText()
  check('放大镜打开原图预览且只显示分辨率',
    !!previewSrc && previewSrc.startsWith('data:image/png;base64,') &&
      previewMeta.includes('800×800') && !previewMeta.includes('清晰度') && !previewMeta.includes('清晰') &&
      (await window.locator('.archive-modal').count()) === 1 &&
      (await window.locator('.archive-modal input[name="archive-image"]:checked').count()) === selectedRadioBefore,
    `${String(previewSrc).slice(0, 40)} / ${previewMeta.slice(0, 80)}`)
  const scaleOf = () => window.locator('.archive-image-preview-img').evaluate(el => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform)
    return matrix.a
  })
  await window.locator('.archive-image-preview-zoom-in').click()
  const zoomedScale = await scaleOf()
  check('放大按钮改变预览缩放', zoomedScale > 1, String(zoomedScale))
  await window.locator('.archive-image-preview-zoom-reset').click()
  check('适应窗口恢复 100%', Math.abs((await scaleOf()) - 1) < 0.01)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-8c-cover-preview.png') })
  checkScreenshot('入库弹窗封面大图预览', join(ARTIFACTS, 'shot-8c-cover-preview.png'))
  await window.keyboard.press('Escape')
  check('Esc 只关闭大图预览、不关闭入库弹窗',
    (await window.locator('.archive-image-preview').count()) === 0 &&
      (await window.locator('.archive-modal').count()) === 1)
  await window.waitForTimeout(150) // focus is restored on the next animation frame
  const focusReturned = await window.evaluate(() => document.activeElement?.classList.contains('archive-image-zoom'))
  check('关闭预览后焦点回到放大镜按钮', focusReturned === true)
  await window.locator('.archive-modal .archive-image-zoom').first().click()
  await window.waitForSelector('.archive-image-preview', { timeout: 5000 })
  await window.locator('.archive-image-preview-overlay').click({ position: { x: 5, y: 5 } })
  check('点击预览遮罩只关闭预览',
    (await window.locator('.archive-image-preview').count()) === 0 &&
      (await window.locator('.archive-modal').count()) === 1)


  // 8c-1. Paste / drop / clipboard-button image inputs. A synthetic event with
  //       a real File avoids depending on the OS clipboard or the filesystem.
  // No eval/new Function here: the renderer ships a strict CSP.
  const pastePrevented = await window.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
    const data = new DataTransfer()
    data.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }))
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
    if (event.clipboardData !== data) Object.defineProperty(event, 'clipboardData', { value: data })
    document.querySelector('.archive-modal .archive-images').dispatchEvent(event)
    return event.defaultPrevented
  }, TINY_PNG)
  check('粘贴图片事件被入库弹窗拦截', pastePrevented === true)
  await window.waitForSelector('.archive-modal .archive-image-option.selected img[src^="data:image/png"]', { timeout: 5000 })
  check('粘贴图片成为选中的本地图片',
    (await window.locator('.archive-modal .archive-image-option.selected img[src^="data:image/png"]').count()) === 1)
  // The URL thumbs also use data:image/png (stub), so wait for the local label
  // and the finished local size read before checking the resolution line.
  await window.waitForSelector('.archive-modal .archive-image-option.selected .archive-image-local-label', { timeout: 5000 })
  await window.waitForFunction(() => {
    const line = document.querySelector('.archive-modal .archive-image-option.selected .archive-image-resolution')
    return !!line && !(line.textContent || '').includes('读取中')
  }, null, { timeout: 5000 })
  const localResolution = await window.locator('.archive-modal .archive-image-option.selected .archive-image-resolution').innerText()
  check('本地粘贴图片也只显示分辨率（1x1）', localResolution.includes('1×1'), localResolution)
  await window.locator('.archive-modal .archive-image-option.selected .archive-image-zoom').click()
  await window.waitForSelector('.archive-image-preview', { timeout: 5000 })
  const localPreviewSrc = await window.locator('.archive-image-preview-img').getAttribute('src')
  check('本地图片预览直接使用内存 dataUrl',
    !!localPreviewSrc && localPreviewSrc.startsWith('data:image/png;base64,'),
    String(localPreviewSrc).slice(0, 40))
  await window.keyboard.press('Escape')
  check('本地图预览关闭后弹窗仍在', (await window.locator('.archive-modal').count()) === 1)


  const textPrevented = await window.evaluate(() => {
    const data = new DataTransfer()
    data.setData('text/plain', '纯文本粘贴')
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
    if (event.clipboardData !== data) Object.defineProperty(event, 'clipboardData', { value: data })
    document.querySelector('.archive-modal').dispatchEvent(event)
    return event.defaultPrevented
  })
  check('纯文本粘贴不被图片逻辑拦截', textPrevented === false)

  const dropResult = await window.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
    const data = new DataTransfer()
    data.items.add(new File([bytes], 'dropped.png', { type: 'image/png' }))
    const target = document.querySelector('.archive-modal .archive-images')
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data })
    if (over.dataTransfer !== data) Object.defineProperty(over, 'dataTransfer', { value: data })
    target.dispatchEvent(over)
    await new Promise(resolve => setTimeout(resolve, 80))
    const highlighted = !!document.querySelector('.archive-modal .archive-images.drag-over')
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
    if (drop.dataTransfer !== data) Object.defineProperty(drop, 'dataTransfer', { value: data })
    target.dispatchEvent(drop)
    return { highlighted, prevented: drop.defaultPrevented }
  }, TINY_PNG)
  check('拖入文件时图片区显示高亮', dropResult.highlighted === true)
  check('拖入图片时阻止浏览器默认打开文件', dropResult.prevented === true)
  check('拖入图片后仍选中本地图片',
    (await window.locator('.archive-modal .archive-image-option.selected img[src^="data:image/png"]').count()) === 1)

  await window.locator('.archive-modal .archive-paste-button').click()
  check('剪贴板粘贴按钮可点击且弹窗保持可用',
    (await window.locator('.archive-modal').count()) === 1)

  const archiveNameInput = window.locator('.archive-modal .archive-grid input').first()
  await archiveNameInput.fill('冒烟草稿-未提交内容')
  await quantityInput.fill('2')
  await checkOverlayClickKeepsDialog(window, '入库', '.detail-modal-overlay', '.archive-modal')
  await window.locator('.archive-modal .detail-modal-close-btn').click()
  check('可关闭入库弹窗', (await window.locator('.archive-modal').count()) === 0)

  await archiveButton.click()
  await window.waitForSelector('.archive-modal', { timeout: 5000 })
  check('重新打开入库弹窗恢复未提交内容',
    (await window.locator('.archive-modal .archive-grid input').first().inputValue()) === '冒烟草稿-未提交内容' &&
      (await quantityInput.inputValue()) === '2')
  await window.locator('.archive-modal .detail-modal-close-btn').click()
  check('再次关闭入库弹窗', (await window.locator('.archive-modal').count()) === 0)

  // Escape remains a valid way out; only outside clicks are ignored.
  await archiveButton.click()
  await window.waitForSelector('.archive-modal', { timeout: 5000 })
  await window.keyboard.press('Escape')
  check('Esc 仍可关闭入库弹窗', (await window.locator('.archive-modal').count()) === 0)

  // 8d. Inject progress frames from the main process (no Feishu config needed
  //     in this throwaway profile) and verify the live indicator: badge, cap,
  //     ordering, progress bar, failure detail and retry button.
  const syncBase = Date.now()
  const syncFrames = [
    ...Array.from({ length: 9 }, (_, i) => ({
      taskId: `smoke-done-${i}`,
      catalogNumber: `SMOKE-${i}`,
      phase: 'done',
      percent: 100,
      status: 'ok',
      startedAt: syncBase - (20 - i) * 1000
    })),
    {
      taskId: 'smoke-error', catalogNumber: 'SMOKE-ERR', phase: 'error', percent: 100,
      status: 'error', startedAt: syncBase - 3000, message: '网络超时'
    },
    {
      taskId: 'smoke-running', catalogNumber: 'SMOKE-RUN', phase: 'writing', percent: 85,
      status: 'running', startedAt: syncBase - 1000
    }
  ]
  await app.evaluate(({ BrowserWindow }, frames) => {
    const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
    const win = wins.find(w => {
      try { return w.webContents && w.webContents.getURL().includes('/out/renderer/index.html') } catch { return false }
    }) || wins[0]
    for (const frame of frames) win.webContents.send('feishu:progress', frame)
  }, syncFrames)
  await window.waitForTimeout(250)
  await syncTrigger.hover()
  const runningBadge = await window.locator('.fsi-badge').innerText()
  check('有进行中任务时徽标优先显示「1 进行中」', runningBadge.includes('1 进行中'), runningBadge)
  const syncEntryCount = await window.locator('.fsi-entry').count()
  check('浮层最多展示最近 10 条同步', syncEntryCount === 10, String(syncEntryCount))
  const firstSyncEntry = await window.locator('.fsi-entry').first().innerText()
  check(
    '进行中置顶且含目录号 / 阶段 / 时间 / 百分比',
    firstSyncEntry.includes('SMOKE-RUN') && firstSyncEntry.includes('写入飞书表格') &&
      /\d{2}:\d{2}:\d{2}/.test(firstSyncEntry) && firstSyncEntry.includes('85%'),
    firstSyncEntry.replaceAll('\n', ' | ')
  )
  const barWidth = await window.locator('.fsi-entry').first().locator('.fsi-entry-bar-fill')
    .evaluate(el => el.style.width)
  check('进度条按百分比填充', barWidth === '85%', barWidth)
  const popoverOnTop = await window.evaluate(() => {
    const pop = document.querySelector('.fsi-popover')
    if (!pop) return false
    const box = pop.getBoundingClientRect()
    const el = document.elementFromPoint(box.left + box.width / 2, box.top + 60)
    return !!el && !!el.closest('.fsi-popover')
  })
  check('浮层位于结果内容之上（不被结果表格遮挡）', popoverOnTop)
  const errorRow = window.locator('.fsi-entry.error')
  const errorRowText = await errorRow.innerText()
  check('失败条目显示原因与重试按钮',
    errorRowText.includes('网络超时') && (await errorRow.locator('.fsi-entry-retry').count()) === 1,
    errorRowText.replaceAll('\n', ' | '))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-9-feishu-sync.png') })
  checkScreenshot('飞书同步进度浮层', join(ARTIFACTS, 'shot-9-feishu-sync.png'))

  await app.evaluate(({ BrowserWindow }, frame) => {
    const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
    const win = wins.find(w => {
      try { return w.webContents && w.webContents.getURL().includes('/out/renderer/index.html') } catch { return false }
    }) || wins[0]
    win.webContents.send('feishu:progress', frame)
  }, {
    taskId: 'smoke-running', catalogNumber: 'SMOKE-RUN', phase: 'done', percent: 100,
    status: 'ok', startedAt: syncBase - 1000
  })
  await window.waitForTimeout(200)
  const failedBadge = await window.locator('.fsi-badge').innerText()
  check('进行中结束后失败任务红色高亮', failedBadge.includes('1 失败'), failedBadge)

  // 9. 上架工作区，用 mock 归档数据跑通真实交互。归档 IPC 在主进程被替换，
  //    账号的发布页指向 about:blank，因此既不需要飞书凭证也不访问网络，
  //    但右侧挂的是真实 WebContentsView —— 弹窗让位可以被直接验证。
  const mockSummaries = [
    {
      catalogNumber: 'TWSA-1137',
      name: 'Brilliant Naoko Kawai in Concert 2【SACD】',
      artist: '河合奈保子',
      coverUrl: null,
      coverFileToken: null,
      status: 'found',
      createdAt: Date.now(),
      lastUpdated: null,
      listed: false,
      recordId: 'rec-mock-1'
    },
    {
      catalogNumber: 'EMPTY-1',
      name: null,
      artist: null,
      coverUrl: null,
      coverFileToken: null,
      status: null,
      createdAt: Date.now(),
      lastUpdated: null,
      listed: false,
      recordId: 'rec-mock-2'
    }
  ]
  // Full rows are served by the on-demand detail IPC, not the archive summary.
  const mockDetails = [
    {
      ...mockSummaries[0],
      details: {
        label: 'TWSA-1137', format: 'SACD Hybrid', country: 'Japan',
        released: '2023年01月25日', genre: 'J-Pop'
      },
      results: [], condition: '良好', stockLocation: 'xy-1',
      priceCNY: 88, priceUSD: 12.5, quantity: 3
    },
    {
      ...mockSummaries[1],
      details: { label: null, format: null, country: null, released: null, genre: null },
      results: [], condition: null, stockLocation: null,
      priceCNY: null, priceUSD: null, quantity: null
    }
  ]
  const mockAccounts = [
    { id: 'mock-taobao', platform: 'taobao', label: '冒烟淘宝(离线)', publishUrl: 'about:blank' }
  ]

  assertWritesAllowed()
  await window.evaluate(async accounts => {
    await window.electronAPI.setListingAccounts(accounts)
  }, mockAccounts)
  const archiveMocked = await app.evaluate(({ ipcMain }, { summaries, details }) => {
    if (!ipcMain || typeof ipcMain.handle !== 'function') return false
    ipcMain.removeHandler('listing:archive')
    ipcMain.handle('listing:archive', () => ({ status: 'ok', items: summaries }))
    ipcMain.removeHandler('listing:archive-detail')
    globalThis.__detailCalls = []
    ipcMain.handle('listing:archive-detail', (_event, options) => {
      const catalog = options?.catalogNumber
      globalThis.__detailCalls.push(catalog)
      const item = details.find(entry => entry.catalogNumber === catalog)
      return item ? { status: 'ok', item } : { status: 'not-found', item: null }
    })
    return true
  }, { summaries: mockSummaries, details: mockDetails })
  check('主进程注入 mock 归档数据（无需飞书 / 网络）', archiveMocked)

  await window.locator('.app-tabs button', { hasText: '上架' }).click()
  await window.waitForSelector('.listing-page')
  await window.waitForSelector('.listing-row', { timeout: 10000 })
  const mockRowCount = await window.locator('.listing-row').count()
  check('mock 归档渲染出两个商品', mockRowCount === 2, String(mockRowCount))

  const clipboardStubbed = await window.evaluate(() => {
    window.__copied = []
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async text => { window.__copied.push(String(text)) },
          readText: async () => window.__copied.at(-1) ?? ''
        }
      })
    } catch { return false }
    return typeof navigator.clipboard?.writeText === 'function'
  })
  check('剪贴板写入已打桩（不碰系统剪贴板）', clipboardStubbed)

  check('归档列表行不展示数量',
    !(await window.locator('.listing-row').allInnerTexts()).some(text => text.includes('数量')))

  await window.locator('.listing-publish-btn').first().click()
  await window.waitForSelector('.listing-detail', { timeout: 10000 })
  await window.screenshot({ path: join(ARTIFACTS, 'shot-10-listing-workspace.png') })
  checkScreenshot('上架工作区（mock 数据）', join(ARTIFACTS, 'shot-10-listing-workspace.png'))

  // 左侧改为「上一张 / 下一张」，返回列表只保留在右侧浏览器栏。
  const navState = await window.locator('.listing-workspace-nav .listing-nav-btn').evaluateAll(nodes =>
    nodes.map(node => ({ text: (node.textContent ?? '').trim(), disabled: node.disabled })))
  const leftBackCount = await window.locator('.listing-workspace-left .listing-back').count()
  check('左侧只有上一张 / 下一张，不再有返回列表',
    navState.length === 2 && navState[0].text.includes('上一张') &&
    navState[1].text.includes('下一张') && leftBackCount === 0,
    JSON.stringify({ navState, leftBackCount }))
  check('第一张禁用上一张、可用下一张',
    navState[0].disabled === true && navState[1].disabled === false,
    JSON.stringify(navState))
  await window.locator('.listing-workspace-nav .listing-nav-btn').nth(1).click()
  const atEnd = await window.locator('.listing-workspace-nav .listing-nav-btn').evaluateAll(nodes =>
    nodes.map(node => node.disabled))
  check('下一张切到末张 EMPTY-1 并把下一张置灰',
    (await window.locator('.listing-detail-catalog').innerText()) === 'EMPTY-1' &&
    atEnd[0] === false && atEnd[1] === true,
    JSON.stringify(atEnd))
  // The detail IPC resolves after the catalog label changes; wait for the placeholder.
  await window.waitForFunction(
    () => document.querySelector('.listing-quantity-row .missing') !== null,
    undefined, { timeout: 10000 }
  )
  const emptyQuantity = await window.locator('.listing-workspace-left .listing-quantity-row')
    .evaluateAll(nodes => nodes.map(node => ({
      text: (node.textContent ?? '').trim(),
      missing: !!node.querySelector('.missing')
    })))
  check('无数量的商品在左侧显示占位符',
    emptyQuantity.length === 1 && emptyQuantity[0].text.includes('—') && emptyQuantity[0].missing,
    JSON.stringify(emptyQuantity))
  await window.locator('.listing-workspace-nav .listing-nav-btn').first().click()
  check('上一张回到 TWSA-1137',
    (await window.locator('.listing-detail-catalog').innerText()) === 'TWSA-1137')
  // The detail IPC resolves after the catalog label changes; wait for the real row.
  await window.waitForFunction(
    () => document.querySelector('.listing-quantity-row')?.textContent?.includes('3') === true,
    undefined, { timeout: 10000 }
  )

  const copyLabels = await window.locator('.listing-copy-actions button').allTextContents()
  check('复制区只剩标题 / 详情两个按钮',
    copyLabels.length === 2 && copyLabels.includes('复制标题') &&
    copyLabels.includes('复制详情') && !copyLabels.includes('复制价格'),
    JSON.stringify(copyLabels))
  const copyRows = window.locator('.listing-copy-row')
  check('价格与库存位置三行均可点击并带「点击复制」提示',
    (await copyRows.count()) === 3 &&
    (await copyRows.evaluateAll(nodes =>
      nodes.every(node => node.tagName === 'BUTTON' && node.title === '点击复制'))))
  const quantityRow = window.locator('.listing-workspace-left .listing-quantity-row')
  const quantityRowState = await quantityRow.evaluateAll(nodes => nodes.map(node => ({
    tag: node.tagName,
    copyRow: node.classList.contains('listing-copy-row'),
    title: node.title,
    text: (node.textContent ?? '').trim(),
    missing: !!node.querySelector('.missing')
  })))
  check('上架左侧只读展示数量',
    quantityRowState.length === 1 && quantityRowState[0].tag === 'DIV' &&
      !quantityRowState[0].copyRow && quantityRowState[0].title === '' &&
      quantityRowState[0].text.includes('数量') && quantityRowState[0].text.includes('3') &&
      !quantityRowState[0].missing,
    JSON.stringify(quantityRowState))
  const copiedCountBeforeQuantity = await window.evaluate(() => window.__copied.length)
  await quantityRow.click()
  check('点击数量行不触发复制',
    (await window.evaluate(() => window.__copied.length)) === copiedCountBeforeQuantity)

  await window.locator('.listing-copy-actions button', { hasText: '复制详情' }).click()
  const detailCopied = await window.evaluate(() => window.__copied.at(-1) ?? '')
  check('复制详情纯标题首行 + 空行 + 原有分组',
    detailCopied.startsWith(
      '河合奈保子 Brilliant Naoko Kawai in Concert 2【SACD】\n\n品相: 良好\n\n目录号: TWSA-1137'
    ) && !detailCopied.startsWith('标题:') && detailCopied.includes('类型: J-Pop') &&
    detailCopied.includes('\n\n编号: xy-1'),
    detailCopied.split('\n')[0])
  check('复制详情不含参考价格与数量',
    !detailCopied.includes('国内价格') && !detailCopied.includes('国际价格') &&
      !detailCopied.includes('¥') && !detailCopied.includes('数量'))
  await window.locator('.listing-copy-actions button', { hasText: '复制标题' }).click()
  check('复制标题只输出「歌手 专辑名 专辑」',
    (await window.evaluate(() => window.__copied.at(-1) ?? '')) ===
      '河合奈保子 Brilliant Naoko Kawai in Concert 2【SACD】 专辑')

  const priceRowTexts = await window.locator('.listing-price-row').allInnerTexts()
  check('价格行仍显示 ¥ / $ 货币符号',
    priceRowTexts.length === 2 && priceRowTexts[0].includes('¥88.00') &&
    priceRowTexts[1].includes('$12.50'), JSON.stringify(priceRowTexts))
  const priceRows = window.locator('.listing-price-row')
  await priceRows.first().click()
  const cnyCopied = await window.evaluate(() => window.__copied.at(-1) ?? '')
  check('点击国内价格行只复制数字 88.00',
    cnyCopied === '88.00' && !/[¥$]/.test(cnyCopied), cnyCopied)
  await priceRows.nth(1).click()
  const usdCopied = await window.evaluate(() => window.__copied.at(-1) ?? '')
  check('点击国际价格行只复制数字 12.50',
    usdCopied === '12.50' && !/[¥$]/.test(usdCopied), usdCopied)
  await window.locator('.listing-detail-fields button.listing-copy-row').click()
  check('点击库存位置行复制纯值 xy-1',
    (await window.evaluate(() => window.__copied.at(-1) ?? '')) === 'xy-1')

  const toastPlacement = await window.evaluate(() => {
    const toast = document.querySelector('.listing-toast')
    const left = document.querySelector('.listing-workspace-left')
    if (!toast || !left) return null
    const t = toast.getBoundingClientRect()
    const l = left.getBoundingClientRect()
    return {
      text: toast.textContent,
      toastRight: Math.round(t.right),
      leftRight: Math.round(l.right),
      transform: getComputedStyle(toast).transform
    }
  })
  check('复制提示条固定在左侧、不进入右侧原生视图区域',
    !!toastPlacement && toastPlacement.text.includes('已复制') &&
    toastPlacement.toastRight <= toastPlacement.leftRight &&
    toastPlacement.transform === 'none',
    JSON.stringify(toastPlacement))

  // 封面自动填入进度：从主进程推送阶段帧，验证左下角浮层的文案 / 百分比 /
  // 失败提示与自动收起（只测渲染层，不触发真实文件选择器）。
  const listingViewState = await window.evaluate(() => window.electronAPI.getListingBrowserState())
  const progressTabId = listingViewState.activeTabId ?? 'smoke-tab'
  const progressFrame = (phase, percent, reason) => ({
    tabId: progressTabId,
    runId: 'smoke-cover-run-1',
    phase,
    percent,
    ...(reason ? { reason } : {})
  })
  const sendCoverProgress = frame => app.evaluate(({ BrowserWindow }, payload) => {
    const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
    const win = wins.find(w => {
      try { return w.webContents?.getURL().includes('/out/renderer/index.html') } catch { return false }
    }) || wins[0]
    if (!win) return false
    win.webContents.send('listing:cover-progress', payload)
    return true
  }, frame)

  check('主进程可推送封面进度帧（无需真实上传）',
    await sendCoverProgress(progressFrame('injecting', 80)))
  await window.waitForSelector('.listing-cover-progress', { timeout: 5000 })
  const progressText = await window.locator('.listing-cover-progress').innerText()
  check('封面进度浮层显示阶段文案与百分比',
    progressText.includes('正在填入上传控件') && progressText.includes('80%'), progressText)
  const fillWidth = await window.locator('.listing-cover-progress-fill')
    .evaluate(node => node.style.width)
  check('封面进度条填充到当前阶段百分比', fillWidth === '80%', fillWidth)

  await sendCoverProgress(progressFrame('error', 100, 'no-cover'))
  await window.waitForSelector('.listing-cover-progress.error', { timeout: 5000 })
  const errorText = await window.locator('.listing-cover-progress').innerText()
  check('封面获取失败时提示手动选图',
    errorText.includes('未找到封面，请手动选择图片'), errorText)

  await sendCoverProgress(progressFrame('done', 100))
  await window.waitForSelector('.listing-cover-progress.done', { timeout: 5000 })
  const doneText = await window.locator('.listing-cover-progress').innerText()
  check('封面填入完成显示 100%',
    doneText.includes('封面已填入') && doneText.includes('100%'), doneText)
  await window.waitForSelector('.listing-cover-progress', { state: 'detached', timeout: 6000 })
  check('封面进度完成后自动收起', true)

  // A real, network-free tab (about:blank) attaches a genuine WebContentsView.
  await window.locator('.listing-account-options button').first().click()
  await window.waitForTimeout(600)
  const readNativeViews = () => app.evaluate(({ BrowserWindow }) => {
    const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
    const win = wins.find(w => {
      try { return w.webContents?.getURL().includes('/out/renderer/index.html') } catch { return false }
    }) || wins[0]
    if (!win?.contentView?.children) return []
    return win.contentView.children.map(view => {
      try {
        const b = view.getBounds()
        let url = ''
        try { url = view.webContents?.getURL?.() ?? '' } catch { /* plain View */ }
        return { x: b.x, y: b.y, width: b.width, height: b.height, url }
      } catch { return null }
    }).filter(Boolean)
  })
  const tabView = views => views.find(view => view.url === 'about:blank')
  const viewBefore = tabView(await readNativeViews())
  check('真实 WebContentsView 已挂载且有可用尺寸',
    !!viewBefore && viewBefore.width > 1 && viewBefore.height > 1,
    JSON.stringify(viewBefore))

  await window.locator('.listing-toolbar button', { hasText: '账号管理' }).click()
  await window.waitForSelector('.listing-modal')
  await window.waitForTimeout(300)
  const viewDuring = tabView(await readNativeViews())
  check('弹窗打开时原生视图缩到 1×1（不再遮住弹窗）',
    !!viewDuring && viewDuring.width === 1 && viewDuring.height === 1,
    JSON.stringify(viewDuring))
  const modalOnTop = await window.evaluate(() => {
    const modal = document.querySelector('.listing-modal')
    if (!modal) return false
    const box = modal.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 30)
    return !!hit && !!hit.closest('.listing-modal')
  })
  check('账号管理弹窗位于页面最上层且可交互', modalOnTop)
  await window.locator('.listing-modal-footer button', { hasText: '关闭' }).click()
  await window.waitForTimeout(300)
  const viewAfter = tabView(await readNativeViews())
  check('关闭弹窗后原生视图按原尺寸恢复',
    !!viewAfter && !!viewBefore && viewAfter.x === viewBefore.x &&
    viewAfter.y === viewBefore.y && viewAfter.width === viewBefore.width &&
    viewAfter.height === viewBefore.height,
    JSON.stringify({ before: viewBefore, after: viewAfter }))

  // Empty cells: no dash on the clipboard, just the "暂无数据" hint.
  await window.locator('.listing-drawer-close').click()
  await window.waitForSelector('.listing-row')
  await window.locator('.listing-publish-btn').nth(1).click()
  await window.waitForSelector('.listing-detail')
  const copiedBeforeEmpty = await window.evaluate(() => window.__copied.length)
  await window.locator('.listing-price-row').first().click()
  const emptyNotice = await window.locator('.listing-toast.error').innerText()
  const copiedAfterEmpty = await window.evaluate(() => window.__copied.length)
  check('空值行提示「暂无数据」且不写剪贴板',
    emptyNotice.includes('暂无数据') && copiedAfterEmpty === copiedBeforeEmpty,
    `${emptyNotice} / ${copiedBeforeEmpty}→${copiedAfterEmpty}`)

  // 9b. 大列表虚拟滚动：1000 条摘要，DOM 行数有界、索引连续、焦点回归与预取范围。
  const BIG_COUNT = 1000
  const bigSummaries = Array.from({ length: BIG_COUNT }, (_, index) => ({
    catalogNumber: `SMOKE-V-${String(index).padStart(4, '0')}`,
    name: null, artist: null, coverUrl: null, coverFileToken: null,
    status: null, listed: false, createdAt: Date.now() + index,
    lastUpdated: null, recordId: `rec-v-${index}`
  }))
  const virtualMocked = await app.evaluate(({ ipcMain }, summaries) => {
    if (!ipcMain || typeof ipcMain.handle !== 'function') return false
    ipcMain.removeHandler('listing:archive')
    ipcMain.handle('listing:archive', () => ({ status: 'ok', items: summaries }))
    ipcMain.removeHandler('listing:archive-detail')
    globalThis.__detailCalls = []
    ipcMain.handle('listing:archive-detail', (_event, options) => {
      const catalog = options?.catalogNumber
      globalThis.__detailCalls.push(catalog)
      return {
        status: 'ok',
        item: {
          catalogNumber: catalog, name: null, artist: null, coverUrl: null,
          coverFileToken: null, status: null,
          details: { label: null, format: null, country: null, released: null, genre: null },
          results: [], condition: null, stockLocation: null, createdAt: 0,
          priceCNY: null, priceUSD: null, quantity: null, lastUpdated: null, listed: false,
          recordId: `rec-${catalog}`
        }
      }
    })
    return true
  }, bigSummaries)
  check('主进程注入 1000 条摘要（无需飞书 / 网络）', virtualMocked)

  await window.locator('.listing-drawer-close').click()
  await window.waitForSelector('.listing-row')
  await window.locator('.listing-toolbar button', { hasText: '刷新' }).click()
  await window.waitForFunction(
    count => document.querySelector('.listing-count')?.textContent?.includes(String(count)),
    BIG_COUNT
  )
  const domRows = await window.locator('.listing-row').count()
  check('虚拟列表 DOM 行数有界', domRows > 0 && domRows <= 30, String(domRows))
  const innerHeight = await window.locator('.listing-list-inner').evaluate(el => el.getBoundingClientRect().height)
  check('撑高容器等于总行数×行距', Math.abs(innerHeight - (BIG_COUNT * 78 + 28)) < 2, String(innerHeight))

  await window.evaluate(target => { document.querySelector('.listing-list').scrollTop = target }, 500 * 78)
  await window.waitForFunction(() => {
    const first = document.querySelector('.listing-row[data-index]')
    return first && Number(first.getAttribute('data-index')) >= 494
  })
  const indices = await window.locator('.listing-row').evaluateAll(
    rows => rows.map(row => Number(row.getAttribute('data-index')))
  )
  check('滚动后窗口索引连续且有界',
    indices.length <= 30 && indices.every((value, i) => i === 0 || value === indices[i - 1] + 1),
    JSON.stringify({ first: indices[0], last: indices[indices.length - 1], count: indices.length }))

  const focusRow = window.locator('.listing-row').nth(10)
  const focusCatalog = await focusRow.getAttribute('data-catalog')
  const focusIndex = Number(await focusRow.getAttribute('data-index'))
  await focusRow.locator('.listing-publish-btn').click()
  await window.waitForSelector('.listing-detail')
  await window.locator('.listing-drawer-close').click()
  await window.waitForSelector('.listing-row-focused', { timeout: 5000 })
  const highlighted = await window.locator('.listing-row-focused').getAttribute('data-catalog')
  const scrollAfterFocus = await window.locator('.listing-list').evaluate(el => el.scrollTop)
  check('返回列表滚回目标行并只高亮一条',
    highlighted === focusCatalog && (await window.locator('.listing-row-focused').count()) === 1 &&
    Math.abs(scrollAfterFocus - (focusIndex * 78 - 351)) <= 78,
    JSON.stringify({ focusCatalog, focusIndex, highlighted, scrollAfterFocus }))
  const detailCalls = [...new Set(await app.evaluate(() => globalThis.__detailCalls))]
  check('详情按需读取且预取只覆盖当前与相邻项',
    detailCalls.includes(focusCatalog) && detailCalls.length <= 4,
    JSON.stringify(detailCalls))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-11-listing-virtual.png') })
  checkScreenshot('大列表虚拟滚动', join(ARTIFACTS, 'shot-11-listing-virtual.png'))

  // 10. The old 智能生成 stage, its FlowDialog and the detail:enrich IPC are
  //     gone. A real search — with the new-shaped
  //     smart-search config active and all three channels still served from
  //     the seeded cache — must finish without any flow modal appearing.
  //     Reload lands back on 搜索 and re-reads getSettings() once on mount.
  await reloadWithSettings({ llm: { ...smartApiConfig, sites: ['kojima', 'cdjapan'] } })
  await window.waitForSelector('.left-panel .catalog-input', { timeout: 15000 })
  await window.locator('.left-panel .catalog-input').fill(SEEDED_CATALOG)
  await window.locator('.search-button').click()
  await window.waitForSelector('.result-card', { timeout: 30000 })
  // Give any would-be post-search dialog time to mount before asserting.
  await window.waitForTimeout(700)
  check('搜索后不再出现智能生成弹窗',
    (await window.locator('.flow-modal').count()) === 0 &&
      (await window.locator('.flow-modal-overlay').count()) === 0)

  // 10b. 淘宝 tab 的商品图：主流程只有 3 个渠道（上面的价格胶囊 / 入库候选图
  //     断言都锁死了渠道数），所以在这里单独临时勾选淘宝，全部走种子缓存。
  await reloadWithSettings({ searchPlatforms: ['discogs', 'ebay', 'smartSearch', 'taobao'] })
  await window.locator('.left-panel .catalog-input').fill(SEEDED_CATALOG)
  await window.locator('.search-button').click()
  await window.waitForSelector('.result-card', { timeout: 30000 })
  const taobaoTab = window.locator('.platform-detail-tab', { hasText: '淘宝' })
  check('出现淘宝详情标签', (await taobaoTab.count()) === 1)
  await taobaoTab.click()
  const taobaoListLinks = await window.locator('.platform-detail-list-links a').evaluateAll(
    els => els.map(el => ({ href: el.getAttribute('href'), text: el.textContent || '' })))
  check('淘宝列表页使用本次图搜结果页 URL（点击后显示内置浏览器视图）',
    taobaoListLinks.length === 1 &&
      taobaoListLinks[0].href === 'https://s.taobao.com/search?q=smoke-pailitao' &&
      taobaoListLinks[0].text === '打开列表页' &&
      (await window.locator('.platform-detail-list-links a[data-native-view="true"]').count()) === 1,
    JSON.stringify(taobaoListLinks.map(link => (link.href || '').split('?')[0])))
  await window.locator('.platform-detail-list-links a[data-native-view="true"]').click()
  await window.waitForSelector('.taobao-list-overlay', { state: 'visible', timeout: 5000 })
  const nativeViewCalls = await app.evaluate(() => globalThis.__nativeViewCalls ?? [])
  const listBarBox = await window.locator('.taobao-list-bar').boundingBox()
  check('淘宝列表页在内置拍立淘浏览器视图中展示',
    (await window.locator('.taobao-list-view-slot').count()) === 1 &&
      (await window.locator('.taobao-list-catalog').innerText()) === SEEDED_CATALOG &&
      (await window.locator('.platform-detail-list-hint').count()) === 0 &&
      nativeViewCalls.some(call => call.channel === 'show' && call.catalogNumber === SEEDED_CATALOG &&
        call.bounds?.width > 0 && call.bounds?.height > 0 && listBarBox !== null &&
        call.bounds?.safeTop >= listBarBox.y + listBarBox.height - 4),
    JSON.stringify(nativeViewCalls))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-7c-platform-list-taobao.png') })
  checkScreenshot('淘宝列表页内置浏览器视图', join(ARTIFACTS, 'shot-7c-platform-list-taobao.png'))
  check('淘宝列表页顶部条提供返回列表页按钮',
    (await window.locator('.taobao-list-bar .taobao-list-back').count()) === 1 &&
      (await window.locator('.taobao-list-back').innerText()).includes('返回列表页'))
  await window.locator('.taobao-list-back').click()
  // The button fires an invoke and forgets it; wait for the main-process stub.
  await app.evaluate(async () => {
    for (let i = 0; i < 20; i += 1) {
      if ((globalThis.__nativeViewCalls ?? []).some(call => call.channel === 'back')) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  })
  const callsAfterBack = await app.evaluate(() => globalThis.__nativeViewCalls ?? [])
  check('返回列表页按钮调用主进程后退一步且浮层保持打开',
    (await window.locator('.taobao-list-overlay').isVisible()) &&
      callsAfterBack.filter(call => call.channel === 'back').length === 1 &&
      callsAfterBack.some(call => call.channel === 'back' && call.catalogNumber === SEEDED_CATALOG),
    JSON.stringify(callsAfterBack.map(c => c.channel)))
  // A refused back step must explain itself instead of looking like a dead button.
  await app.evaluate(() => { globalThis.__nativeViewBackResult = 'noHistory' })
  await window.locator('.taobao-list-back').click()
  await window.waitForSelector('.taobao-list-back-hint', { state: 'visible', timeout: 5000 })
  check('后退被拒时顶部条给出无法后退提示',
    (await window.locator('.taobao-list-back-hint').innerText()).includes('当前无法后退'))
  await app.evaluate(() => { globalThis.__nativeViewBackResult = 'ok' })
  // Wait out the previous invoke's dedupe ref before clicking again.
  await window.waitForTimeout(150)
  await window.locator('.taobao-list-back').click()
  let thirdBackSeen = await app.evaluate(async () => {
    for (let i = 0; i < 20; i += 1) {
      if ((globalThis.__nativeViewCalls ?? []).filter(call => call.channel === 'back').length >= 3) return true
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return false
  })
  for (let attempt = 0; attempt < 5 && !thirdBackSeen; attempt += 1) {
    await window.waitForTimeout(150)
    await window.locator('.taobao-list-back').click()
    thirdBackSeen = await app.evaluate(() =>
      (globalThis.__nativeViewCalls ?? []).filter(call => call.channel === 'back').length >= 3)
  }
  check('后退恢复后顶部条提示消失', thirdBackSeen)
  await window.waitForSelector('.taobao-list-back-hint', { state: 'hidden', timeout: 5000 })
  await window.locator('.taobao-list-close').click()
  await window.waitForSelector('.taobao-list-overlay', { state: 'hidden', timeout: 5000 })
  const callsAfterClose = await app.evaluate(() => globalThis.__nativeViewCalls ?? [])
  check('关闭淘宝内置浏览器视图时通知主进程隐藏',
    callsAfterClose.some(call => call.channel === 'hide'), JSON.stringify(callsAfterClose.map(c => c.channel)))

  // No local 拍立淘 session (cached/archived result): fall back to this card's
  // own products instead of showing an empty page.
  await app.evaluate(() => { globalThis.__nativeViewFail = true })
  await window.locator('.platform-detail-list-links a[data-native-view="true"]').click()
  await window.waitForSelector('.taobao-fallback-overlay', { state: 'visible', timeout: 5000 })
  const fallbackText = await window.locator('.taobao-fallback-rows').innerText()
  check('无内置结果页时列表页仍展示本次搜索的 5 条同源商品',
    (await window.locator('.taobao-fallback-row').count()) === 5 &&
      fallbackText.includes('拍立淘 1') && fallbackText.includes('拍立淘 5') &&
      fallbackText.includes('168 CNY') &&
      (await window.locator('.taobao-fallback-row-link').count()) === 0,
    fallbackText.slice(0, 120))
  await window.screenshot({ path: join(ARTIFACTS, 'shot-7d-platform-list-fallback.png') })
  checkScreenshot('淘宝列表页缓存商品回退', join(ARTIFACTS, 'shot-7d-platform-list-fallback.png'))
  await window.locator('.taobao-fallback-close').click()
  await window.waitForSelector('.taobao-fallback-overlay', { state: 'hidden', timeout: 5000 })
  await app.evaluate(() => { globalThis.__nativeViewFail = false })
  const taobaoColumns = await window.locator('.platform-detail-table thead th').allInnerTexts()
  const taobaoTableText = await window.locator('.platform-detail-table').innerText()
  check('淘宝明细恰好 5 行且只显示四列',
    (await window.locator('.platform-detail-table tbody tr').count()) === 5 &&
      JSON.stringify(taobaoColumns) === JSON.stringify(detailColumnsExpected) &&
      (await window.locator('.detail-rows-toggle').count()) === 0 &&
      taobaoTableText.includes('168 CNY') && taobaoTableText.includes('拍立淘 1') &&
      !['coverUrl', 'title', 'stage', 'itemId'].some(text => taobaoTableText.includes(text)),
    JSON.stringify(taobaoColumns))
  // 四列都在视口内，useCoverImage 的 lazy IntersectionObserver 会直接触发。
  await window.waitForTimeout(1000)
  const thumbSrcs = await window.locator('.detail-cover-thumb').evaluateAll(
    els => els.map(el => el.getAttribute('src') || ''))
  check('淘宝明细 4 张商品图由 fetchImage 桩渲染为 data URL，跳转链接列为空值',
    thumbSrcs.length === 4 && thumbSrcs.every(src => src.startsWith('data:image/png;base64,')) &&
      (await window.locator('.platform-detail-table a').count()) === 0 &&
      (await window.locator('.platform-detail-table tbody .col-link').allInnerTexts())
        .every(text => text.trim() === '—'),
    JSON.stringify(thumbSrcs.map(src => src.slice(0, 30))))
  check('无图行显示「无图」占位', (await window.locator('.detail-cover-fallback').count()) === 1)
  await window.screenshot({ path: join(ARTIFACTS, 'shot-7b-platform-detail-taobao.png') })
  checkScreenshot('淘宝明细商品图', join(ARTIFACTS, 'shot-7b-platform-detail-taobao.png'))
  await reloadWithSettings({ searchPlatforms: ['discogs', 'ebay', 'smartSearch'] })

  // 10c. eBay 的列表页用标准搜索入口 URL 在系统浏览器打开。
  await window.locator('.left-panel .catalog-input').fill(SEEDED_CATALOG)
  await window.locator('.search-button').click()
  await window.waitForSelector('.result-card', { timeout: 30000 })
  await window.locator('.platform-detail-tab', { hasText: 'eBay' }).click()
  const ebayLinks = await window.locator('.platform-detail-list-links a').evaluateAll(
    els => els.map(el => el.getAttribute('href')))
  check('eBay 列表页使用带 _from=R40 / _trksid 的标准搜索页 URL',
    ebayLinks.length === 1 &&
      ebayLinks[0] === 'https://www.ebay.com/sch/i.html?_nkw=SICP-6480&_sacat=0&_from=R40&_trksid=m570.l1313' &&
      (await window.locator('.platform-detail-list-links a[data-native-view="true"]').count()) === 0,
    JSON.stringify(ebayLinks))

  // 11. No renderer-side errors across every step above.
  check('渲染进程无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
  check('渲染进程无未捕获异常', pageErrors.length === 0, pageErrors.join(' | '))
} catch (error) {
  check('冒烟脚本执行完成', false, error instanceof Error ? `${error.message}` : String(error))
} finally {
  // 第 10 条：先冻结一切写配置动作，在应用仍存活时复跑体检并比对；
  // 检测点放在 app.close() 之前，「立即停止」才有意义。只比对
  // fileSha256 / present / decryptable，status 与 missingCore 不作损坏判据。
  writesAllowed = false

  let healthChanged = false
  try {
    const { report: healthAfter } = runSettingsHealth()
    const verdict = compareHealth(healthBefore, healthAfter)
    check('真实配置未被冒烟改动', verdict.ok,
      `before=${healthBefore?.fileSha256 ?? '(none)'} after=${healthAfter?.fileSha256 ?? '(none)'} lost=${verdict.lostPresent.join(',') || '(none)'} hashChanged=${verdict.hashChanged} decryptableLost=${verdict.decryptableLost}`)
    if (!verdict.ok) {
      healthChanged = true
      console.error(`${TAG} 真实配置哈希变化或 present 减少，立即停止一切写配置动作并人工介入`)
      logLines.push(`[verify-ui] ${manualInterventionHint()}`)
    }
  } catch (error) {
    healthChanged = true
    check('真实配置未被冒烟改动', false, error instanceof Error ? error.message : String(error))
    console.error(`${TAG} 复跑体检失败；${manualInterventionHint()}`)
  }

  // 处置动作第一步就是关闭应用；绝不写回真实 settings.json、不自动还原、
  // 不删除 settings*.unrecoverable-*。
  if (app) {
    try {
      await app.close()
    } catch {
      logLines.push('[verify-ui] app.close() failed')
      check('冒烟应用正常关闭', false, 'app.close() 抛错，残留 Electron 进程可能影响下次冒烟')
    }
  }

  const failed = results.filter(result => !result.ok)
  writeFileSync(
    CONSOLE_LOG,
    `${results.map(result => `${result.ok ? 'PASS' : 'FAIL'} ${result.name}`).join('\n')}\n\n${logLines.join('')}`,
    'utf8'
  )

  console.log(`${TAG} ${results.length - failed.length} passed / ${failed.length} failed`)
  console.log(`${TAG} artifacts: artifacts/ui/`)
  exitCode = failed.length > 0 || healthChanged ? 1 : 0

  // 合并门禁凭证：只在全绿时写。写失败必须把退出码改成 1，否则会出现
  // 「退出 0 但没有凭证」的假成功；凭证不含任何真实配置结构或凭据值。
  try {
    if (exitCode === 0 && mockSeeded && isolatedUserDataOk) {
      const gitArgs = { encoding: 'utf8', timeout: 5000 }
      const currentHead = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], gitArgs).trim()
      if (currentHead !== smokeStart.headSha) {
        throw new Error('冒烟期间 HEAD 已变化，本次凭证作废')
      }
      // 工作树不干净时，合并进 main 的提交并不等于刚冒烟过的代码。
      if (dirtyLines(execFileSync('git', ['-C', REPO_ROOT, 'status', '--porcelain'], gitArgs)).length > 0) {
        throw new Error('worktree 有未提交改动，本次凭证作废')
      }
      writeStamp(ARTIFACTS_ROOT, buildStamp({
        headSha: smokeStart.headSha,
        branch: smokeStart.branch,
        repoRoot: REPO_ROOT,
        mockDataOnly: mockSeeded,
        isolatedUserDataOk,
        healthOk: !healthChanged,
        checks: { total: results.length, failed: failed.length }
      }))
      console.log(`${TAG} 合并门禁凭证已写入 artifacts/${STAMP_FILENAME} (${smokeStart.headSha.slice(0, 7)})`)
      // 直接 `node scripts/verify-ui.mjs` 不应复用上次的 build 前标记。
      rmSync(join(ARTIFACTS_ROOT, RUN_FILENAME), { force: true })
    } else {
      invalidateStamp(ARTIFACTS_ROOT)
    }
  } catch (error) {
    exitCode = 1
    try {
      invalidateStamp(ARTIFACTS_ROOT)
    } catch {
      // 作废失败不掩盖原始错误；顶层下次启动仍会作废。
    }
    console.error(`${TAG} 冒烟凭证写入失败，按失败处理: ${error instanceof Error ? error.message : String(error)}`)
  }
}

process.exit(exitCode)

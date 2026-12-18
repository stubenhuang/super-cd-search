/**
 * Constants and pure helpers for the local-session Taobao image search.
 *
 * Everything that depends on Taobao's current page/API shape lives here as a
 * table so a page redesign can be handled by changing constants instead of
 * rewiring the CDP capture, queue or result-cleaning code.
 * No Electron / Node imports: this module is shared and directly unit-testable.
 */

export const TAOBAO_SEARCH_PARTITION = 'persist:taobao-search'
/**
 * In-page 返回列表页 button signals through window.open. The main process
 * denies this window and performs one history step instead of navigating.
 */
export const TAOBAO_BACK_ACTION_URL = 'https://s.taobao.com/__scd_list_back__'
export const TAOBAO_RISK_CHANNEL = 'taobao:risk'
/** Ask the renderer to close the in-app 列表页 view before a new 拍立淘 job reuses it. */
export const TAOBAO_LIST_CLOSE_CHANNEL = 'taobao:list:close-view'
/** Why the in-app list view could not take one browser-style back step. */
export type TaobaoListBackResult = 'ok' | 'busy' | 'invalid' | 'wrongCatalog' | 'noHistory'
/** Why clearing the local 拍立淘 login state could not complete. */
export type TaobaoLoginClearResult = 'ok' | 'busy' | 'failed'
/** Busts retired cache shapes, incl. results without the captured listUrl and cached no-cover placeholders. */
export const TAOBAO_CACHE_CONTEXT = 'taobao-pailitao-v5'
/** Context-dependent no-match: never cache, because a later chain may supply a cover. */
export const TAOBAO_NO_COVER_ERROR = '无可用封面图，无法执行拍立淘图搜'
/** Only the first 拍立淘 result rows, in page order, ever reach the app. */
export const TAOBAO_MAX_RESULT_ITEMS = 5
/**
 * Internal candidate pool. 拍立淘 ranks by visual similarity, so the target CD
 * can sit behind books/prints showing the same artwork; keeping more rows lets
 * the identity gate find it while the UI still shows at most 5 matches.
 */
export const TAOBAO_CANDIDATE_ITEMS = 20

/** Wall-clock ceilings and anti-risk pacing. Code constants, not user settings. */
export const TAOBAO_LIMITS = {
  imageTimeoutMs: 90_000,
  jobTimeoutMs: 150_000,
  jitterMinMs: 1500,
  jitterMaxMs: 3500
} as const

export const TAOBAO_RISK_TIMEOUT_MS = 300_000
/** No new risk signal for this long before a normal response counts as recovery. */
export const TAOBAO_RECOVERY_QUIET_MS = 1500

/** Page kept alive in the hidden view; the camera/upload control lives here. */
export const TAOBAO_IMAGE_SEARCH_URL = 'https://s.taobao.com/'
const TAOBAO_RESULT_PAGE_PATH = /^\/(?:search|imgsearch|list|pailitao)/i
const TAOBAO_NON_RESULT_PATH = /\/login|\/item\.|\/member|\/api\/|\/security/i

/** https + Taobao session host, with no credentials, explicit port or fragment. */
export function isTaobaoSessionUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 4096) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.hash ||
        parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    return host === 's.taobao.com' || host === 'www.taobao.com' ||
      host === 'www.tmall.com' || host === 'main.m.taobao.com' ||
      host.endsWith('.taobao.com') || host.endsWith('.tmall.com')
  } catch {
    return false
  }
}

/** Pages the in-app list view may show: a navigated result page or the SPA entry. */
export function isTaobaoListViewUrl(raw: unknown): raw is string {
  if (!isTaobaoSessionUrl(raw)) return false
  const parsed = new URL(raw)
  const host = parsed.hostname.toLowerCase()
  if (host.startsWith('login.') || host.includes('login.taobao.com') ||
      host.includes('login.m.taobao.com') || host.includes('login.tmall.com')) return false
  if (isTaobaoResultPageUrl(raw)) return true
  return parsed.hostname === 's.taobao.com' && parsed.pathname === '/'
}

/**
 * Whether the local 拍立淘 view is currently on a result page (as opposed to
 * the image-search entry, a login hop or a security challenge). Used to decide
 * if that very view can simply be shown to the user.
 */
export function isTaobaoResultPageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 4096) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.hash || parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    if (host !== 's.taobao.com' && host !== 'www.taobao.com' && host !== 'www.tmall.com' &&
        host !== 'main.m.taobao.com' && !host.endsWith('.taobao.com')) return false
    const path = parsed.pathname.toLowerCase()
    return TAOBAO_RESULT_PAGE_PATH.test(path) && !TAOBAO_NON_RESULT_PATH.test(path)
  } catch {
    return false
  }
}
/** Tried in order when looking for the 拍立淘 upload control. */
export const TAOBAO_UPLOAD_SELECTORS: readonly string[] = [
  'input[type="file"][accept*="image"]',
  '#image-search-custom-file-input',
  '.imgsearch-upload input[type="file"]',
  '.search-img-upload input[type="file"]',
  'input[type="file"]'
]
/** After the bytes are injected the page shows a preview with a confirm button. */
export const TAOBAO_CONFIRM_SELECTORS: readonly string[] = [
  '.upload-button.upload-button-active',
  '[class*="upload-button"][class*="active"]',
  '.image-search-panel button[type="button"]',
  '[class*="imgsearch"] [class*="search-btn"]'
]

export const TAOBAO_ITEM_URL_PREFIX = 'https://item.taobao.com/item.htm?id='

export type TaobaoRiskPhase =
  | 'idle'
  | 'login'
  | 'challenge'
  | 'verifying'
  | 'done'
  | 'cancelled'
  | 'timeout'

export type TaobaoRiskReason =
  | 'login'
  | 'x5secdata'
  | 'validate'
  | 'slider'
  | 'recovered'
  | 'cancel'
  | 'timeout'
  | 'abort'
  | null

export interface TaobaoRiskEvent {
  phase: TaobaoRiskPhase
  reason: TaobaoRiskReason
  catalogNumber: string | null
  message?: string
}

export interface TaobaoViewBounds {
  x: number
  y: number
  width: number
  height: number
  /** Safety line (bottom edge of the dialog's DOM top bar); view top stays below it. */
  safeTop?: number
}

export function isUsableTaobaoBounds(value: unknown): value is TaobaoViewBounds {
  if (!value || typeof value !== 'object') return false
  const b = value as Record<string, unknown>
  return [b.x, b.y, b.width, b.height].every(v => typeof v === 'number' && Number.isFinite(v)) &&
    (b.width as number) > 0 && (b.height as number) > 0 &&
    (b.safeTop === undefined || (typeof b.safeTop === 'number' && Number.isFinite(b.safeTop)))
}

/** URLs / API names / body keys that identify a 拍立淘 result response. */
export interface TaobaoCaptureRule {
  id: string
  urlHints: readonly string[]
  apiHints: readonly string[]
  bodyMarkers: readonly string[]
  itemKeys: readonly string[]
  /** Object-key paths whose arrays hold the 拍立淘 search result list. */
  resultKeys: readonly string[]
  /** Object-key paths whose arrays hold 猜你喜欢 / 推荐 modules. */
  avoidKeys: readonly string[]
}

/**
 * The 拍立淘 list and the 猜你喜欢 feed share `mtop.relationrecommend...`, so
 * the two are told apart by the payload's array path, never by the API name.
 * Ordered by preference: the first matching key is the most likely result list.
 */
export const TAOBAO_SEARCH_ARRAY_KEYS: readonly string[] = [
  'itemlist', 'itemList', 'itemsArray', 'auctions', 'resultList',
  'searchResultList', 'searchList', 'itemListModule', 'listItem', 'items'
]
export const TAOBAO_RECOMMEND_ARRAY_KEYS: readonly string[] = [
  'recommend', 'recommendList', 'relationRecommend', 'guessYouLike',
  'guessULike', 'youMayLike', 'recList', 'feeds', 'waterfall', 'similar'
]

/** Flat / nested image field names seen in mtop item rows and older scrapers. */
export const TAOBAO_IMAGE_KEYS: readonly string[] = [
  'pic_url', 'picUrl', 'image', 'img', 'picUrlFull', 'mainPic', 'coverUrl',
  'pic', 'pic_path', 'picPath', 'imageUrl', 'imgUrl', 'pictureUrl', 'mainPictureUrl'
]
/** Keys whose value is an image array (or an array of image objects). */
export const TAOBAO_IMAGE_ARRAY_KEYS: readonly string[] = [
  'images', 'imageGallery', 'pictures', 'imgs', 'imageList', 'picList', 'itemImages'
]
/** Keys read from an image object inside such an array. */
export const TAOBAO_IMAGE_OBJECT_KEYS: readonly string[] = [
  'url', 'picUrl', 'imageUrl', 'imgUrl', 'src', 'path', 'image'
]
export const TAOBAO_IMAGE_MAX_DEPTH = 2
export const TAOBAO_IMAGE_ARRAY_SCAN = 4

export type TaobaoArrayTier = 'search' | 'fallback' | 'recommend'

/** Classify an array by the object keys leading to it (recommend wins ties). */
export function classifyTaobaoArrayPath(path: readonly string[]): TaobaoArrayTier {
  const segments = path.map(key => key.toLowerCase())
  if (segments.some(s => TAOBAO_RECOMMEND_ARRAY_KEYS.some(k => s.includes(k.toLowerCase())))) {
    return 'recommend'
  }
  if (segments.some(s => TAOBAO_SEARCH_ARRAY_KEYS.some(k => s.includes(k.toLowerCase())))) {
    return 'search'
  }
  return 'fallback'
}

/** Preference rank of the first search-list key in a path (lower wins). */
export function taobaoArrayKeyRank(path: readonly string[]): number {
  const segments = path.map(key => key.toLowerCase())
  for (const [index, key] of TAOBAO_SEARCH_ARRAY_KEYS.entries()) {
    if (segments.some(s => s.includes(key.toLowerCase()))) return index
  }
  return Number.MAX_SAFE_INTEGER
}

export const TAOBAO_CAPTURE_RULES: readonly TaobaoCaptureRule[] = [
  {
    id: 'image-recommend',
    urlHints: [
      'h5api.m.taobao.com',
      'mtop.relationrecommend.wirelessrecommend.recommend',
      'imgsearch',
      'relationrecommend',
      'itemlist'
    ],
    apiHints: [
      'mtop.relationrecommend.wirelessrecommend.recommend',
      'mtop.taobao.pailitao',
      'imgsearch'
    ],
    bodyMarkers: ['itemlist', 'itemList', 'resultList', 'auctions', 'itemsArray', 'imgsearch'],
    itemKeys: [
      'itemlist', 'itemList', 'items', 'itemsArray', 'auctions', 'resultList',
      'searchResultList', 'searchList', 'itemListModule', 'listItem', 'data'
    ],
    resultKeys: TAOBAO_SEARCH_ARRAY_KEYS,
    avoidKeys: TAOBAO_RECOMMEND_ARRAY_KEYS
  }
]

export const TAOBAO_ITEM_ARRAY_KEYS: readonly string[] = TAOBAO_CAPTURE_RULES[0].itemKeys

/** Risk identifiers seen in Taobao redirects, headers and mtop JSON bodies. */
export const TAOBAO_RISK_MARKERS: readonly string[] = [
  'FAIL_SYS_USER_VALIDATE',
  'x5secdata',
  'x5sec',
  'RGV587_ERROR',
  '_____tmd_____',
  '滑块',
  'captcha'
]

export type RiskKind = 'login' | 'x5secdata' | 'validate' | 'slider'

export interface RiskInput {
  url: string
  headers?: Record<string, string>
  body?: string
}

/** Redirect to the login domain wins: it decides which dialog text to show. */
export function detectRiskSignal(input: RiskInput): RiskKind | null {
  const url = String(input.url ?? '').toLowerCase()
  if (url.includes('login.taobao.com') || url.includes('login.m.taobao.com') || url.includes('login.tmall.com')) {
    return 'login'
  }
  const headerText = Object.entries(input.headers ?? {})
    .map(([key, value]) => `${key}:${value}`)
    .join(' ')
    .toLowerCase()
  if (headerText.includes('x5secdata') || headerText.includes('x5sec')) return 'x5secdata'
  const body = String(input.body ?? '')
  const lower = body.toLowerCase()
  if (body.includes('FAIL_SYS_USER_VALIDATE') || body.includes('RGV587_ERROR') || body.includes('_____tmd_____')) {
    return 'validate'
  }
  if (lower.includes('x5secdata') || lower.includes('x5sec')) return 'x5secdata'
  if (body.includes('滑块') || lower.includes('captcha') || body.includes('安全验证')) return 'slider'
  return null
}

export interface CaptureResponseMeta {
  url: string
  status: number
  mimeType: string
  type: string
}

/**
 * URL hints are the primary signal; body markers catch mtop responses whose
 * URL is opaque but whose payload still carries the 拍立淘 result structure.
 */
export function matchCaptureRule(meta: CaptureResponseMeta, body: string): TaobaoCaptureRule | null {
  const url = String(meta.url ?? '').toLowerCase()
  const text = String(body ?? '')
  for (const rule of TAOBAO_CAPTURE_RULES) {
    if (rule.urlHints.some(hint => url.includes(hint.toLowerCase()))) return rule
    const apiHit = rule.apiHints.some(hint => url.includes(hint.toLowerCase()) || text.includes(hint))
    const markerHits = rule.bodyMarkers.filter(marker => text.includes(marker)).length
    if (apiHit || markerHits >= 2) return rule
  }
  return null
}

/** Carrier / 引流 words that must never enter the CD price statistics. */
export const TAOBAO_BLACKLIST_PATTERNS: readonly RegExp[] = [
  /黑胶/, /\bLP\b/i, /12\s*寸/, /7\s*寸/, /唱片\s*机/, /磁带/, /卡带/, /海报/, /空盒/,
  /亚克力/, /周边/, /数字版/, /无损/, /百度云/, /\bMP3\b/i, /定金/, /补差价/, /网盘/,
  // 拍立淘 matches cover *artwork*: the same photo appears on books and prints.
  /图书/, /书籍/, /画册/, /明信片/, /原版书/
]

/** Title features that raise a same-cover result's edition confidence. */
export const TAOBAO_EDITION_WEIGHTS: Readonly<Record<string, number>> = {
  日版: 4,
  日盤: 3,
  首版: 3,
  OBI: 4,
  侧标: 3,
  帯: 2,
  全新: 2,
  未拆: 2,
  正版: 1,
  现货: 1
}

/** Acceptable CNY price band relative to the international price anchor. */
export const TAOBAO_PRICE_ANCHOR_RATIO = { min: 0.25, max: 3.5 } as const

/**
 * Official white-background covers match Taobao main images far better than
 * Discogs photos of a physical disc, so photo sources are deliberately last.
 */
export function coverSourceRank(url: string): number {
  const host = (() => {
    try { return new URL(url).hostname.toLowerCase() } catch { return '' }
  })()
  if (!host) return 0
  if (host === 'cdjapan.co.jp' || host.endsWith('.cdjapan.co.jp') ||
      host === 'neowing.co.jp' || host.endsWith('.neowing.co.jp')) return 5
  if (host === 'hmv.co.jp' || host.endsWith('.hmv.co.jp')) return 4
  if (host === 'tower.jp' || host.endsWith('.tower.jp')) return 3
  // `i.ebayimg.com` also contains "yimg": only real Yahoo image hosts count.
  if (host === 'yimg.jp' || host.endsWith('.yimg.jp') ||
      host === 'yahoo.co.jp' || host.endsWith('.yahoo.co.jp') ||
      host === 'yahoo.com' || host.endsWith('.yahoo.com') ||
      host === 'yimg.com' || host.endsWith('.yimg.com')) return 2
  if (host === 'discogs.com' || host.endsWith('.discogs.com') || host.includes('discogs')) return 1
  return 0
}

/** Absolute, safe-looking https URL or null. Host allowlisting happens later. */
export function normalizeTaobaoCoverUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  // mtop rows sometimes use a scheme-less CDN host (`img.alicdn.com/x.jpg`).
  // Only a dotted hostname qualifies; relative paths and every other scheme
  // (javascript:/data:/ftp:) still fail the protocol check below.
  const bareHost = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(trimmed)
  const candidate = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : bareHost ? `https://${trimmed}` : trimmed
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname) return null
    if (url.protocol === 'http:') url.protocol = 'https:'
    return url.toString()
  } catch {
    return null
  }
}

import type { CDDetails, ListingAccount, ListingPlatform, QueryResult, QueryStatus } from './types'

/** Best available result for the aggregate row, preferring one with an album name. */
export function pickPrimaryResult(results: readonly QueryResult[]): QueryResult | undefined {
  return results.find(result => result.status === 'found' && result.name) ||
    results.find(result => result.status === 'found') ||
    results[0]
}

/** Number-column guard: missing/NaN/Infinity values become null. */
export function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Read-only display value of the 数量 number column. Uses the same domain as
 * the 入库 dialog (positive integers), so a legacy 0 / 1.5 cell is hidden rather
 * than shown alongside an empty input; missing or malformed shapes are safe.
 */
export function formatListingQuantity(value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? String(value)
    : null
}

/** One archived catalog number, restored from the Feishu 汇总表. */
export interface ArchivedListing {
  catalogNumber: string
  name: string | null
  artist: string | null
  coverUrl: string | null
  /**
   * file_token of the Feishu `coverUrl` attachment. A locally uploaded cover
   * has no public URL at all, so the token is the only way to display/inject
   * it. Also kept for rows with a URL so a dead CDN link can fall back to it.
   */
  coverFileToken: string | null
  status: QueryStatus | null
  details: CDDetails
  /** Full platform results, restored from the resultsJson column. */
  results: QueryResult[]
  /** 品相 column, maintained in the 入库 dialog / Feishu table. */
  condition: string | null
  /** 库存位置 column, maintained in the 入库 dialog / Feishu table. */
  stockLocation: string | null
  /** Feishu record creation time (ms epoch); fallback for legacy rows. */
  createdAt: number | null
  /** Manual 国内价格 (CNY) from the 入库 dialog. */
  priceCNY: number | null
  /** Manual 国际价格 (USD) from the 入库 dialog. */
  priceUSD: number | null
  /** 数量 number column; only the full detail row carries it. */
  quantity: number | null
  /** App-stamped last product-data update (ms epoch); null for legacy rows. */
  lastUpdated: number | null
  /** Value of the 已上架 checkbox in the 汇总表. */
  listed: boolean
  /** Feishu record id, reused when writing the listed state back. */
  recordId: string | null
}

/** Compact row used by the archive cache, IPC and the list; no `results` blob. */
export type ArchivedListingSummary = Pick<ArchivedListing,
  'catalogNumber' | 'name' | 'artist' | 'coverUrl' | 'coverFileToken' |
  'status' | 'listed' | 'createdAt' | 'lastUpdated' | 'recordId'>

export interface ListingArchiveResult {
  status: 'ok' | 'unconfigured' | 'error'
  items: ArchivedListingSummary[]
  message?: string
  /** Epoch ms when the main-process cache filled these items; absent on a fresh read or mocked result. */
  fetchedAt?: number | null
  /** True when `items` are past the cache TTL and a background refresh is running. */
  stale?: boolean
  /** True when the read overlapped a Feishu write; the snapshot was not cached and should not replace visible rows. */
  untrusted?: boolean
  /** Fingerprint of the actual Feishu field set used for this snapshot. */
  fieldSetKey?: string
}

/** Result of loading one row's full detail for the 上架 drawer. */
export interface ListingDetailResult {
  status: 'ok' | 'unconfigured' | 'error' | 'not-found'
  item: ArchivedListing | null
  message?: string
  stale?: boolean
  generation?: number
}

/** Channel used to push cache-invalidation frames from main to the renderer. */
export const LISTING_ARCHIVE_INVALIDATED_CHANNEL = 'listing:archive-invalidated'

export type ListingArchiveInvalidationReason =
  | 'write'
  | 'settings'
  | 'fields'
  | 'cache-clear'
  | 'updated'
  | 'swr-failed'

/** Lightweight invalidation frame: never carries archive items or incremental data. */
export interface ListingArchiveInvalidation {
  reason: ListingArchiveInvalidationReason
  generation: number
  fetchedAt?: number | null
  message?: string
}

/** Persisted state of one tab so it can be restored on the next launch. */
export interface ListingTabSnapshot {
  id: string
  accountId: string
  url: string
  title: string
}

export interface ListingAccountTabs {
  tabs: ListingTabSnapshot[]
  activeTabId: string | null
}

export interface ListingTabsState {
  version: 1
  accounts: Record<string, ListingAccountTabs>
}

/** Live state pushed from the main process to the browser bar renderer. */
export interface ListingTabView {
  tabId: string
  accountId: string
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
}

export interface ListingBrowserState {
  open: boolean
  accountId: string | null
  accountLabel: string
  tabs: ListingTabView[]
  activeTabId: string | null
  address: string
  canGoBack: boolean
  canGoForward: boolean
  error: string | null
}

/** Rectangle (CSS/DIP pixels) reserved for the native WebContentsView. */
export interface ListingViewBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Cover image bound to the product currently open in the 上架 drawer. The
 * main process uses it to fill a captured file chooser from memory, without
 * writing any image file to disk. Null clears the binding (e.g. backToList).
 */
export interface ListingCoverContext {
  catalogNumber: string
  coverUrl: string | null
  /** Feishu attachment token for a locally uploaded cover (no public URL). */
  attachmentToken?: string | null
  /** Tab that owns this context, when known. */
  tabId?: string | null
}

/** Channel used to push cover-injection progress from main to the renderer. */
export const LISTING_COVER_PROGRESS_CHANNEL = 'listing:cover-progress'

export type ListingCoverProgressPhase =
  | 'start'
  | 'downloading'
  | 'attachment'
  | 'injecting'
  | 'done'
  | 'error'

/** Why automatic cover filling failed; drives the renderer's failure hint. */
export type ListingCoverProgressReason =
  | 'no-cover'
  | 'fetch-failed'
  | 'inject-failed'
  | 'failed'

/**
 * One frame of the 封面自动填入 progress shown in the 上架 page. `runId`
 * separates consecutive file choosers (publish pages often fire two), so a
 * late frame from an older run cannot overwrite the current one. `percent`
 * is a fixed stage value, never a measured byte count.
 */
export interface ListingCoverProgress {
  tabId: string
  runId: string
  phase: ListingCoverProgressPhase
  /** 0-100. */
  percent: number
  reason?: ListingCoverProgressReason
}

/** Feishu file_tokens are opaque but shape-safe: no path separators or URL characters. */
export function isValidFeishuFileToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export type ListingNavigateAction = 'back' | 'forward' | 'reload' | 'go'

export interface ListingActionResult {
  ok: boolean
  message?: string
  path?: string
}

export const LISTING_TABS_VERSION = 1
export const LISTING_TABS_FILE = 'listing-tabs.json'
export const MAX_LISTING_TABS_PER_ACCOUNT = 20
export const MAX_LISTING_ACCOUNTS = 50

/** Electron stamps the app name and Electron/x.y into the UA; hide both. */
export const LISTING_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.7680.188 Safari/537.36'

/** Default entry points. Accounts may override them with their own publish URL. */
export const DEFAULT_PUBLISH_URL: Record<ListingPlatform, string> = {
  taobao: 'https://seller.taobao.com/',
  xianyu: 'https://www.goofish.com/',
  // Discogs has no single publish form: accounts fall back to the site root,
  // while a real listing opens the matching release page instead.
  discogs: 'https://www.discogs.com/'
}

/**
 * Login flows hop across several Alibaba-owned domains. Discogs is added for
 * its release/sell/inventory pages and its OAuth subdomains. Suffix matching
 * keeps those working while still blocking arbitrary external navigation.
 */
const ALLOWED_HOST_SUFFIXES = [
  'taobao.com', 'goofish.com', 'tmall.com', 'alibaba.com',
  'alicdn.com', 'alipay.com', 'tbcdn.cn', 'aliyun.com', 'taobao.net',
  'discogs.com'
]

export function accountPartition(accountId: string): string {
  return `persist:listing-${accountId}`
}

/** Partition names must stay filesystem-safe and stable. */
export function sanitizeAccountId(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

export function isAllowedListingUrl(raw: string): boolean {
  if (raw === 'about:blank') return true
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  } catch {
    return false
  }
}

function safeString(value: unknown, maxLength = 500): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

function isListingPlatform(value: unknown): value is ListingPlatform {
  return value === 'taobao' || value === 'xianyu' || value === 'discogs'
}

const DISCOGS_RELEASE_ORIGIN = 'https://www.discogs.com'

/**
 * Normalize a possibly user-editable archive link into a canonical, safe
 * release URL. Only https links on discogs.com with a numeric /release/ path
 * are accepted, so a tampered resultsJson cell cannot inject an external URL
 * into the embedded browser.
 */
function normalizeDiscogsReleaseUrl(raw: string | null): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:') return null
    const host = parsed.hostname.toLowerCase()
    if (host !== 'discogs.com' && !host.endsWith('.discogs.com')) return null
    const id = /^\/release\/(\d+)\/?$/.exec(parsed.pathname)?.[1]
    return id ? `${DISCOGS_RELEASE_ORIGIN}/release/${id}` : null
  } catch {
    return null
  }
}

function releaseIdFromRaw(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? String(value) : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const fromUri = /^\/release\/(\d+)\/?$/.exec(trimmed)?.[1]
  if (fromUri) return fromUri
  return /^\d+$/.test(trimmed) ? trimmed : null
}

/**
 * Discogs listings start from a release page ("Sell a copy"), not a generic
 * publish form. Prefer the restored product link, then fall back to the raw
 * scraper rows. Returns null when the archive has no usable release, so the
 * caller can open the account's configurable default URL instead.
 */
export function discogsReleaseUrl(item: Pick<ArchivedListing, 'results'>): string | null {
  const discogs =
    item.results.find(result => result.platform === 'discogs' && result.status === 'found') ??
    item.results.find(result => result.platform === 'discogs')
  if (!discogs) return null

  const fromLink = normalizeDiscogsReleaseUrl(discogs.link)
  if (fromLink) return fromLink

  for (const raw of discogs.rawItems ?? []) {
    for (const key of ['uri', 'id', 'release_id', 'releaseId', 'releaseUrl']) {
      const value = raw[key]
      if (typeof value === 'string') {
        const fromUrl = normalizeDiscogsReleaseUrl(value)
        if (fromUrl) return fromUrl
      }
      const id = releaseIdFromRaw(value)
      if (id) return `${DISCOGS_RELEASE_ORIGIN}/release/${id}`
    }
  }
  return null
}

/**
 * Defensive parse of the account list. Unknown shapes, duplicate ids and
 * non-http publish URLs never reach the browser shell.
 */
export function normalizeListingAccounts(raw: unknown): ListingAccount[] {
  if (!Array.isArray(raw)) return []
  const out: ListingAccount[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (!isListingPlatform(item.platform)) continue
    const id = sanitizeAccountId(safeString(item.id, 80))
    if (!id || seen.has(id)) continue
    const label = safeString(item.label, 60) || id
    const configuredUrl = safeString(item.publishUrl, 1000)
    const publishUrl = isAllowedListingUrl(configuredUrl)
      ? configuredUrl
      : DEFAULT_PUBLISH_URL[item.platform]
    seen.add(id)
    out.push({ id, platform: item.platform, label, publishUrl })
    if (out.length >= MAX_LISTING_ACCOUNTS) break
  }
  return out
}

function normalizeTabs(raw: unknown, accountId: string): ListingTabSnapshot[] {
  if (!Array.isArray(raw)) return []
  const out: ListingTabSnapshot[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const id = safeString(item.id, 80)
    const url = safeString(item.url, 2000)
    if (!id || seen.has(id) || !isAllowedListingUrl(url)) continue
    seen.add(id)
    out.push({
      id,
      accountId: safeString(item.accountId, 80) || accountId,
      url,
      title: safeString(item.title, 200)
    })
    if (out.length >= MAX_LISTING_TABS_PER_ACCOUNT) break
  }
  return out
}

export function normalizeTabState(raw: unknown): ListingTabsState {
  const accounts: Record<string, ListingAccountTabs> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: LISTING_TABS_VERSION, accounts }
  }
  const source = (raw as Record<string, unknown>).accounts
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { version: LISTING_TABS_VERSION, accounts }
  }
  for (const [accountId, value] of Object.entries(source as Record<string, unknown>)) {
    const id = sanitizeAccountId(accountId)
    if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = value as Record<string, unknown>
    const tabs = normalizeTabs(entry.tabs, id)
    const candidate = safeString(entry.activeTabId, 80)
    accounts[id] = {
      tabs,
      activeTabId: tabs.some(tab => tab.id === candidate) ? candidate : (tabs[0]?.id ?? null)
    }
  }
  return { version: LISTING_TABS_VERSION, accounts }
}

/** Pure merge used before writing the tab state to disk. */
export function mergeAccountTabs(
  state: ListingTabsState,
  accountId: string,
  tabs: readonly ListingTabSnapshot[],
  activeTabId: string | null
): ListingTabsState {
  const id = sanitizeAccountId(accountId)
  const accounts = { ...state.accounts }
  if (id) {
    accounts[id] = {
      tabs: [...tabs].slice(0, MAX_LISTING_TABS_PER_ACCOUNT),
      activeTabId
    }
  }
  return { version: LISTING_TABS_VERSION, accounts }
}

export function emptyBrowserState(): ListingBrowserState {
  return {
    open: false,
    accountId: null,
    accountLabel: '',
    tabs: [],
    activeTabId: null,
    address: '',
    canGoBack: false,
    canGoForward: false,
    error: null
  }
}

/**
 * Catalog-number key that ignores the separators marketplaces vary on, so
 * `VRST213` matches an archived `VRST-213` (and vice versa).
 */
export function compactCatalogKey(value: string): string {
  return value.replace(/[\s\-–—_]/g, '').toUpperCase()
}

/** Case-insensitive match over catalog number, album and artist. */
export function listingMatchesQuery(
  item: Pick<ArchivedListing, 'catalogNumber' | 'name' | 'artist'>,
  query: string
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const catalog = item.catalogNumber.toLowerCase()
  const compactNeedle = compactCatalogKey(needle)
  if (catalog.includes(needle)) return true
  if (compactNeedle && compactCatalogKey(catalog).includes(compactNeedle)) return true
  return [item.name, item.artist]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(needle))
}

export interface ListingFilters {
  query: string
  onlyUnlisted: boolean
  /** Inclusive range start (ms epoch); null means unbounded. */
  fromMs: number | null
  /** Inclusive range end (ms epoch, whole second); null means unbounded. */
  toMs: number | null
}

/**
 * Effective time for every 上架 ordering/filtering/display decision: the
 * app-stamped last update when present, otherwise the Feishu creation time.
 * Toggling 已上架 never writes the timestamp, so it cannot move a row here.
 */
export function listingEffectiveTime(
  item: Pick<ArchivedListing, 'lastUpdated' | 'createdAt'>
): number | null {
  if (typeof item.lastUpdated === 'number' && Number.isFinite(item.lastUpdated)) return item.lastUpdated
  return item.createdAt
}

/**
 * Next 未上架 product after `current` in a frozen workspace order. Listed rows
 * are skipped even when the 仅显示未上架 filter is off, and the current row is
 * never returned (the caller has just marked it listed). Returns null at the
 * end of the list, which the 上架 page reports as "no next product".
 */
export function nextUnlistedCatalog(
  order: readonly string[],
  current: string,
  listedCatalogs: ReadonlySet<string>
): string | null {
  const start = order.indexOf(current)
  if (start < 0) return null
  for (const candidate of order.slice(start + 1)) {
    if (candidate !== current && !listedCatalogs.has(candidate)) return candidate
  }
  return null
}

/** Text + listed-state + effective-time filters, preserving the archive's order. */
export function filterArchivedListings<T extends ArchivedListingSummary>(
  items: readonly T[],
  filters: ListingFilters
): T[] {
  const hasTimeRange = filters.fromMs !== null || filters.toMs !== null
  return items.filter(item => {
    if (filters.onlyUnlisted && item.listed) return false
    if (!listingMatchesQuery(item, filters.query)) return false
    if (!hasTimeRange) return true
    const time = listingEffectiveTime(item)
    if (time === null) return false
    if (filters.fromMs !== null && time < filters.fromMs) return false
    if (filters.toMs !== null && time > filters.toMs) return false
    return true
  })
}

/** Oldest first by effective time; rows without one go last, ordered by catalog number. */
export function sortArchivedByTime<T extends ArchivedListingSummary>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const left = listingEffectiveTime(a)
    const right = listingEffectiveTime(b)
    if (left === null && right === null) return a.catalogNumber.localeCompare(b.catalogNumber)
    if (left === null) return 1
    if (right === null) return -1
    if (left !== right) return left - right
    return a.catalogNumber.localeCompare(b.catalogNumber)
  })
}

/**
 * Parse a `datetime-local` value (local time, second precision) into an epoch
 * ms number. Invalid/empty input is unbounded rather than a broken filter.
 */
export function parseListingTimeInput(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const ms = new Date(trimmed).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** Local-time `YYYY-MM-DD HH:mm:ss`, matching the datetime-local filter inputs. */
export function formatListingTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

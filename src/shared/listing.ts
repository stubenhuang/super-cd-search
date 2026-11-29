import type { CDDetails, ListingAccount, ListingPlatform, QueryResult, QueryStatus } from './types'

/** One archived catalog number, restored from the Feishu 汇总表. */
export interface ArchivedListing {
  catalogNumber: string
  name: string | null
  artist: string | null
  coverUrl: string | null
  status: QueryStatus | null
  details: CDDetails
  /** Full platform results, restored from the resultsJson column. */
  results: QueryResult[]
}

export interface ListingArchiveResult {
  status: 'ok' | 'unconfigured' | 'error'
  items: ArchivedListing[]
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

/** Case-insensitive match over catalog number, album and artist. */
export function listingMatchesQuery(
  item: Pick<ArchivedListing, 'catalogNumber' | 'name' | 'artist'>,
  query: string
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [item.catalogNumber, item.name, item.artist]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(needle))
}

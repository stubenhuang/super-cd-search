import type { SmartSearchSite } from './types'
import { isOpenableExternalUrl } from './url-safety'

/**
 * Search/list-page URL templates shared by the main-process source configs and
 * the renderer's per-channel list links. No Electron/Node imports: this module
 * is included in both tsconfig.web.json and tsconfig.node.json.
 */
const enc = (value: string) => encodeURIComponent(value)

export function discogsSearchUrl(catalogNumber: string): string {
  return `https://www.discogs.com/search/?q=${enc(catalogNumber)}`
}

export function ebaySearchUrl(catalogNumber: string): string {
  return `https://www.ebay.com/sch/i.html?_nkw=${enc(catalogNumber)}`
}

export function kojimaSearchUrl(catalogNumber: string): string {
  return `https://kojimarokuon.com/search/?q=${enc(catalogNumber)}`
}

export function cdjapanSearchUrl(catalogNumber: string, page?: number): string {
  return `https://www.cdjapan.co.jp/searchuni?q=${enc(catalogNumber)}${page && page > 1 ? `&page=${page}` : ''}`
}

/** The quote characters must stay encoded; the Reader fetches Yahoo itself. */
export function yahooJinaSearchUrl(catalogNumber: string): string {
  return `https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22${enc(catalogNumber)}%22`
}

export function ndlSearchUrl(catalogNumber: string): string {
  return `https://ndlsearch.ndl.go.jp/api/opensearch?any=${enc(catalogNumber)}&cnt=10`
}

/**
 * Human-facing search pages for the two sources whose fetch URLs are API
 * responses (Reader markdown / OpenSearch XML), not browsable list pages.
 */
export function yahooWebSearchUrl(catalogNumber: string): string {
  return `https://search.yahoo.co.jp/search?p=%22${enc(catalogNumber)}%22`
}

export function ndlWebSearchUrl(catalogNumber: string): string {
  return `https://ndlsearch.ndl.go.jp/search?cs=bib&keyword=${enc(catalogNumber)}`
}

/** Only sources with a browsable search page; neowing has a productUrl only. */
export const SMART_SEARCH_SITE_SEARCH_URLS: Partial<Record<SmartSearchSite, (catalogNumber: string) => string>> = {
  kojima: kojimaSearchUrl,
  cdjapan: cdjapanSearchUrl,
  yahooJina: yahooWebSearchUrl,
  ndl: ndlWebSearchUrl
}

/** Volatile anti-bot / tracking params must not be cached or archived. */
const VOLATILE_QUERY_KEYS = new Set([
  'x5secdata', 'x5sec', 'bxsign', 'spm', '_u', 'sign', 'token', 'appkey',
  't', 'timestamp', 'suid', 'utparam', 'scm', '_'
])
const TAOBAO_API_HOSTS = new Set(['h5api.m.taobao.com', 'h5api.m.tmall.com'])

/** Drop volatile pairs without re-encoding the remaining query bytes. */
function stripVolatileQuery(raw: string): string {
  return raw.split('&').filter(pair => {
    const key = pair.split('=')[0]
    try { return !VOLATILE_QUERY_KEYS.has(decodeURIComponent(key).toLowerCase()) } catch { return false }
  }).join('&')
}

/**
 * A result-page URL captured from the local 拍立淘 session, or null when it is
 * unsafe/irrelevant. Cached and archived values are user-editable inputs, so
 * never echo the raw URL into logs; the caller falls back to the image-search
 * entry page when this returns null.
 */
export function normalizeTaobaoListPageUrl(raw: unknown): string | null {
  if (!isOpenableExternalUrl(raw)) return null
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password) return null
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    if (host.startsWith('login.') || TAOBAO_API_HOSTS.has(host)) return null
    const isTaobaoHost = host === 'taobao.com' || host.endsWith('.taobao.com') ||
      host === 'tmall.com' || host.endsWith('.tmall.com')
    if (!isTaobaoHost) return null
    // Login redirects, item pages and API endpoints are not list pages.
    if (/\/login|\/item\.|\/member|\/api\//.test(parsed.pathname.toLowerCase())) return null
    // Hash-routed queries can carry the same tokens; reject instead of guessing.
    if (parsed.hash) return null
    const query = stripVolatileQuery(parsed.search.replace(/^\?/, ''))
    parsed.search = ''
    const cleaned = parsed.href + (query ? `?${query}` : '')
    return isOpenableExternalUrl(cleaned) ? cleaned : null
  } catch {
    return null
  }
}

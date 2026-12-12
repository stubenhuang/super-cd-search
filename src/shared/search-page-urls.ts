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

/** Only sources with a search-page template; neowing has a productUrl only. */
export const SMART_SEARCH_SITE_SEARCH_URLS: Partial<Record<SmartSearchSite, (catalogNumber: string) => string>> = {
  kojima: kojimaSearchUrl,
  cdjapan: cdjapanSearchUrl,
  yahooJina: yahooJinaSearchUrl,
  ndl: ndlSearchUrl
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
    if (host.startsWith('login.')) return null
    const isTaobaoHost = host === 'taobao.com' || host.endsWith('.taobao.com') ||
      host === 'tmall.com' || host.endsWith('.tmall.com')
    return isTaobaoHost ? raw : null
  } catch {
    return null
  }
}

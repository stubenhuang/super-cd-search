import type { WsaSettings } from './types'

/**
 * Exact hostnames matching the five Japanese CD scraper modules' base URLs.
 * SearchPro's `Site` parameter is sensitive to the exact host: a root domain
 * and a `www.` hostname are not interchangeable.
 */
export const DEFAULT_WSA_SITES = [
  'kojimarokuon.com',
  'www.hmv.co.jp',
  'shopping.yahoo.co.jp',
  'www.cdjapan.co.jp',
  'tower.jp'
] as const

/**
 * Official "指定网址搜索" only accepts one domain per request (only the
 * `exclude:` mode documents up to five). Five is the number of candidate
 * hostnames we probe in order, and therefore the paid-search ceiling:
 * ≤5 probes + ≤2 refinements after a high-confidence hit.
 */
export const MAX_WSA_SITES = 5

const MAX_HOSTNAME_LENGTH = 253
const MAX_SITES_TEXT = 2000
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const SPLIT_RE = /[\s,|;、，；]+/

/**
 * Defaults for the 元宝搜索 (WSA SearchPro) source. The service API KEY is only
 * shown once at creation time, so it must be supplied by the user in settings;
 * it travels only in the `Authorization` header and never reaches logs.
 * The source is an opt-in first-phase catalog-number source (absent from
 * DEFAULT_SEARCH_PLATFORMS); its first SearchPro `Query` is the catalog number
 * verbatim (only whitespace cleanup + a 200-char cap), and an agent may refine
 * it from there.
 * `sites` is the raw settings textarea value, normalized only when a request
 * is built; an explicit empty string disables `Site` (full-web search).
 */
export const DEFAULT_WSA_SETTINGS: WsaSettings = {
  apiKey: '',
  sites: DEFAULT_WSA_SITES.join('\n')
}

/**
 * Merge saved config over defaults and validate scalars. An explicitly cleared
 * `sites: ''` is preserved — replacing it with the defaults would silently
 * re-enable the site restriction the user just turned off.
 */
export function resolveWsaSettings(raw?: Partial<WsaSettings> | null): WsaSettings {
  const saved = raw && typeof raw === 'object' ? raw : {}
  const merged = { ...DEFAULT_WSA_SETTINGS, ...saved }
  return {
    apiKey: typeof merged.apiKey === 'string' ? merged.apiKey : '',
    sites: typeof merged.sites === 'string'
      ? merged.sites.slice(0, MAX_SITES_TEXT)
      : DEFAULT_WSA_SETTINGS.sites
  }
}

/**
 * Free-form settings text (or any malformed legacy value) -> normalized,
 * ordered, deduplicated single hostnames. The order is the probe order; each
 * entry is sent as one `Site` value, never joined with `|`. Nothing here can
 * turn `Site` into the documented `exclude:` filter mode.
 */
export function parseWsaSites(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const token of raw.slice(0, MAX_SITES_TEXT).split(SPLIT_RE)) {
    const value = token.trim()
    // Reject exclusion syntax, credentials, non-ASCII/IDN and stray separators.
    if (!value || /exclude:/i.test(value) || value.includes('@') || value.includes('\\') ||
        /[^\x00-\x7F]/.test(value)) continue
    let url: URL
    try {
      url = /^https?:\/\//i.test(value) ? new URL(value) : new URL(`https://${value}`)
    } catch {
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    // URL.hostname strips paths/ports/case but accepts punycode and IPs.
    if (host.length > MAX_HOSTNAME_LENGTH || IPV4_RE.test(host) ||
        host.includes('xn--') || !HOSTNAME_RE.test(host)) continue
    if (seen.has(host)) continue
    seen.add(host)
    out.push(host)
    if (out.length >= MAX_WSA_SITES) break
  }
  return out
}

/**
 * Local safety net for a single-domain `Site` request: match the hit URL's
 * hostname, never the `WsaHit.site` display label. The dotted boundary
 * prevents `evilwww.hmv.co.jp` from matching `www.hmv.co.jp`.
 */
export function isHostAllowed(value: string | null | undefined, sites: readonly string[]): boolean {
  if (!value || sites.length === 0) return false
  let host: string
  try {
    host = new URL(value).hostname.toLowerCase()
  } catch {
    return false
  }
  return sites.some(site => host === site || host.endsWith(`.${site}`))
}

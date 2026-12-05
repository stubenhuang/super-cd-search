import type { SmartSearchCookies } from './types'

/** Hosts whose cookies the structured jp-market scrapers are allowed to send. */
export const SMART_SEARCH_COOKIE_HOSTS = [
  'www.suruga-ya.jp',
  'auctions.yahoo.co.jp',
  'jp.mercari.com'
] as const

const COOKIE_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
const MAX_COOKIE_ENTRIES = 20
const MAX_COOKIE_VALUE_CHARS = 4096
/** Never let a pasted cookie override the injected region cookie. */
const FORBIDDEN_NAMES = new Set(['country_code', '__proto__', 'constructor', 'prototype'])

/** Trim, length-check and confine cookie values to safe cookie-octet text. */
function cookieValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_COOKIE_VALUE_CHARS) return null
  // No `;`, `,`, quotes or whitespace: a value must not inject another header
  // cookie (browserHeaders) or be rejected by Playwright's addCookies.
  return /[^A-Za-z0-9._~+/=-]/.test(trimmed) ? null : trimmed
}

function putCookie(target: Record<string, string>, name: string, value: unknown): void {
  if (Object.keys(target).length >= MAX_COOKIE_ENTRIES) return
  if (!COOKIE_NAME_PATTERN.test(name) || FORBIDDEN_NAMES.has(name)) return
  const safe = cookieValue(value)
  if (safe !== null) target[name] = safe
}

/**
 * Parse a pasted cookie header (`cf_clearance=...; __cf_bm=...`) or a JSON
 * object into a host map entry. `country_code` is dropped (jp.mercari.com gets
 * it automatically); unknown/malformed names are silently ignored so a stray
 * paste can never inject header control characters.
 */
export function parseCookieInput(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  if (typeof text !== 'string' || !text.trim()) return result
  const source = text.trim().replace(/^cookie:\s*/i, '')

  if (source.startsWith('{')) {
    try {
      const record: unknown = JSON.parse(source)
      if (record && typeof record === 'object' && !Array.isArray(record)) {
        for (const [name, value] of Object.entries(record)) putCookie(result, name, value)
      }
    } catch {
      // Not JSON: fall through to the cookie-header parser.
    }
    if (Object.keys(result).length > 0) return result
  }

  for (const part of source.split(';')) {
    const separator = part.indexOf('=')
    if (separator <= 0) continue
    putCookie(result, part.slice(0, separator).trim(), part.slice(separator + 1))
  }
  return result
}

/**
 * Read-time guard for the encrypted `smartSearchCookies` setting: host
 * whitelist, safe names/values, entry cap and no prototype pollution. Pure —
 * the input is never mutated.
 */
export function normalizeSmartSearchCookies(raw: unknown): SmartSearchCookies {
  const result: SmartSearchCookies = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  const record = raw as Record<string, unknown>
  for (const host of SMART_SEARCH_COOKIE_HOSTS) {
    const entry = record[host]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const cookies: Record<string, string> = {}
    for (const [name, value] of Object.entries(entry)) putCookie(cookies, name, value)
    if (Object.keys(cookies).length > 0) result[host] = cookies
  }
  return result
}

/** Names only, for the masked settings UI and logs — never the values. */
export function cookieNames(cookies: unknown, host: string = SMART_SEARCH_COOKIE_HOSTS[0]): string[] {
  return Object.keys(normalizeSmartSearchCookies(cookies)[host] ?? {})
}

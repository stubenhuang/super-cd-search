import { getSetting } from '../settings'
import { normalizeSmartSearchCookies } from '../../shared/smart-search-cookies'
import type { SmartSearchCookies } from '../../shared/types'

/** Mercari hides results from non-JP egress unless this cookie is present. */
export const MERCARI_COUNTRY_COOKIE = { country_code: 'JP' } as const

/** Host-scoped lookup of normalized cookies; no flat/common entries in the app. */
export function cookiesForUrl(cookies: SmartSearchCookies, url: string): Record<string, string> {
  return { ...(cookies[new URL(url).hostname] ?? {}) }
}

/** Cookies for one request, including the automatic Mercari region cookie. */
export function resolveJpCookies(url: string): Record<string, string> {
  const scoped = cookiesForUrl(normalizeSmartSearchCookies(getSetting('smartSearchCookies')), url)
  return new URL(url).hostname === 'jp.mercari.com'
    ? { ...scoped, ...MERCARI_COUNTRY_COOKIE }
    : scoped
}

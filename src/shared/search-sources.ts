import { PLATFORMS } from './platforms'
import { isSmartSearchApiConfigured, isSmartSearchSitesConfigured } from './smart-search'
import type { Platform, Settings } from './types'

/**
 * Search sources that only talk to an official API. They need their own
 * credentials, so the picker and the orchestrator gate them with the same
 * helpers below as the smart-search channel.
 */
export const CREDENTIAL_SEARCH_PLATFORMS = ['discogs', 'ebay'] as const
export type CredentialSearchPlatform = typeof CREDENTIAL_SEARCH_PLATFORMS[number]

/** The settings needed to decide whether one search source may run. */
export type GateSettings = Pick<Settings,
  'llm' | 'proxyEnabled' | 'proxyHost' | 'proxyPort' |
  'discogsToken' | 'ebayClientId' | 'ebayClientSecret'>

export type SearchSourceUnavailableReason =
  | 'discogs_no_token'
  | 'ebay_no_credentials'
  | 'smart_no_api'
  | 'smart_no_sites'
  | 'proxy_disabled'

export function isCredentialSearchPlatform(platform: Platform): platform is CredentialSearchPlatform {
  return (CREDENTIAL_SEARCH_PLATFORMS as readonly string[]).includes(platform)
}

/** Discogs needs a personal access token; empty/whitespace strings count as absent. */
export function isDiscogsConfigured(settings: GateSettings): boolean {
  return !!settings.discogsToken?.trim()
}

/** eBay Browse API uses OAuth client credentials — both halves are required. */
export function isEbayConfigured(settings: GateSettings): boolean {
  return !!(settings.ebayClientId?.trim() && settings.ebayClientSecret?.trim())
}

/** Same condition the browser pool, throttledFetch and image downloader use. */
export function isProxyConfigured(settings: GateSettings): boolean {
  return !!(settings.proxyEnabled && settings.proxyHost && settings.proxyPort)
}

/** Why a gated source cannot be selected/queried; null when it is available. */
export function searchSourceUnavailableReason(
  platform: Platform,
  settings: GateSettings
): SearchSourceUnavailableReason | null {
  if (platform === 'discogs' && !isDiscogsConfigured(settings)) return 'discogs_no_token'
  if (platform === 'ebay' && !isEbayConfigured(settings)) return 'ebay_no_credentials'
  if (platform !== 'smartSearch') return null
  if (!isSmartSearchApiConfigured(settings.llm)) return 'smart_no_api'
  if (!isSmartSearchSitesConfigured(settings.llm)) return 'smart_no_sites'
  if (!isProxyConfigured(settings)) return 'proxy_disabled'
  return null
}

export function isSearchSourceAvailable(platform: Platform, settings: GateSettings): boolean {
  return searchSourceUnavailableReason(platform, settings) === null
}

/**
 * Read-only projection of a selected platform list: keeps canonical order,
 * de-duplicates and drops unknown ids. Never writes settings and never mutates
 * the input, so closing a switch or clearing credentials preserves the user's
 * selection.
 */
export function filterAllowedPlatforms(
  platforms: readonly Platform[],
  settings: GateSettings
): Platform[] {
  return PLATFORMS.filter(p => platforms.includes(p) && isSearchSourceAvailable(p, settings))
}

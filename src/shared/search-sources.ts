import { PLATFORMS } from './platforms'
import { isLlmConfigured } from './llm'
import type { Platform, Settings } from './types'

/**
 * Search sources whose results are extracted by an LLM from the rendered
 * search-page HTML. They need both a configured LLM and a working proxy, so
 * the picker and the orchestrator gate them with the same helpers below.
 */
export const LLM_SEARCH_PLATFORMS = ['kojima', 'cdjapan'] as const
export type LlmSearchPlatform = typeof LLM_SEARCH_PLATFORMS[number]

/**
 * Search sources that only talk to an official API. They need their own
 * credentials, so the picker and the orchestrator gate them with the same
 * helpers below as the LLM-backed sources.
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
  | 'llm_disabled'
  | 'llm_platform_disabled'
  | 'proxy_disabled'

export function isLlmSearchPlatform(platform: Platform): platform is LlmSearchPlatform {
  return (LLM_SEARCH_PLATFORMS as readonly string[]).includes(platform)
}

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

/** LLM wiring plus the per-platform switch, using enrich.ts's `!== false` semantics. */
export function isLlmPlatformEnabled(settings: GateSettings, platform: LlmSearchPlatform): boolean {
  return isLlmConfigured(settings.llm) && settings.llm?.platformEnabled?.[platform] !== false
}

/** Why a gated source cannot be selected/queried; null when it is available. */
export function searchSourceUnavailableReason(
  platform: Platform,
  settings: GateSettings
): SearchSourceUnavailableReason | null {
  if (platform === 'discogs' && !isDiscogsConfigured(settings)) return 'discogs_no_token'
  if (platform === 'ebay' && !isEbayConfigured(settings)) return 'ebay_no_credentials'
  if (!isLlmSearchPlatform(platform)) return null
  if (!isLlmConfigured(settings.llm)) return 'llm_disabled'
  if (settings.llm?.platformEnabled?.[platform] === false) return 'llm_platform_disabled'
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

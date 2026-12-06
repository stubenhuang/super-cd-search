import type { BarcodeProvider, Platform } from './types'

/**
 * Canonical platform order used across the app: result ordering, export
 * columns and the renderer's platform selector all follow this list.
 */
export const PLATFORMS: Platform[] = [
  'discogs',
  'ebay',
  'smartSearch',
  'xianyu',
  'taobao'
]

/**
 * Image-driven sources. They need a cover image from the text sources, so the
 * orchestrator runs them in a second phase after the text platforms. Both
 * Taobao (Lens visual matches + cover comparison) and Xianyu (reverse-image
 * actor) belong here; the phase-two dispatcher picks the right query per name.
 */
export const IMAGE_PLATFORMS: Platform[] = ['xianyu', 'taobao']

export const PLATFORM_LABELS: Record<Platform, string> = {
  discogs: 'Discogs',
  ebay: 'eBay',
  smartSearch: '智能搜索',
  xianyu: '闲鱼',
  taobao: '淘宝'
}

/**
 * Human-readable label of one platform, falling back to its id.
 *
 * Replaces the `PLATFORM_LABELS[p] || p` idiom that was spelled out at every
 * call site (result cards, detail modal, flow dialog phase text).
 */
export function platformLabel(platform: Platform): string {
  return PLATFORM_LABELS[platform] ?? platform
}

/**
 * Platforms selected by default in the search-page source picker. Paid Apify
 * sources (Taobao / Xianyu) stay opt-in.
 */
export const DEFAULT_SEARCH_PLATFORMS: Platform[] = ['discogs', 'ebay']

/** Barcode -> catalog-number providers in their default priority order. */
export const BARCODE_PROVIDERS: BarcodeProvider[] = ['discogs']

export const DEFAULT_BARCODE_PROVIDERS: BarcodeProvider[] = [...BARCODE_PROVIDERS]

export const BARCODE_PROVIDER_LABELS: Record<BarcodeProvider, string> = {
  discogs: 'Discogs'
}


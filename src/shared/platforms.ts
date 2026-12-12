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
 * Image-driven sources that need the phase-one cover in the second dispatch.
 * Only Xianyu belongs here now: Taobao runs its own serial local-session 拍立淘
 * queue after this phase (see orchestrator / main/taobao-search).
 */
export const IMAGE_PLATFORMS: Platform[] = ['xianyu']

/** Canonical web origin for Discogs release links built from relative `uri` values. */
export const DISCOGS_WEB_ORIGIN = 'https://www.discogs.com'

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
 * sources (Xianyu) and the local-session Taobao source stay opt-in.
 */
export const DEFAULT_SEARCH_PLATFORMS: Platform[] = ['discogs', 'ebay']

/** Barcode -> catalog-number providers in their default priority order. */
export const BARCODE_PROVIDERS: BarcodeProvider[] = ['discogs']

export const DEFAULT_BARCODE_PROVIDERS: BarcodeProvider[] = [...BARCODE_PROVIDERS]

export const BARCODE_PROVIDER_LABELS: Record<BarcodeProvider, string> = {
  discogs: 'Discogs'
}


import type { BarcodeProvider, Platform } from './types'

/**
 * Canonical platform order used across the app: result ordering, export
 * columns and the renderer's platform selector all follow this list.
 */
export const PLATFORMS: Platform[] = [
  'discogs',
  'ebay',
  'kojima',
  'hmv',
  'yahoo',
  'cdjapan',
  'tower',
  'xianyu',
  'taobao',
  'yuanbao'
]

/**
 * Reverse-image-search sources. They need a cover image from the text sources,
 * so the orchestrator runs them in a second phase after the text platforms.
 * Taobao is a keyword source that also runs in that second phase; 元宝搜索
 * is a first-phase catalog-number source in the text registry.
 */
export const IMAGE_PLATFORMS: Platform[] = ['xianyu']

export const PLATFORM_LABELS: Record<Platform, string> = {
  discogs: 'Discogs',
  ebay: 'eBay',
  kojima: 'Kojima Rokuon',
  hmv: 'HMV Japan',
  yahoo: 'Yahoo Shopping',
  cdjapan: 'CDJapan',
  tower: 'Tower Records Japan',
  xianyu: '闲鱼',
  taobao: '淘宝',
  yuanbao: '元宝搜索'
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

/** All barcode -> catalog-number providers in their default priority order. */
export const BARCODE_PROVIDERS: BarcodeProvider[] = [
  'discogs',
  'tower',
  'hmv',
  'yahoo'
]

export const DEFAULT_BARCODE_PROVIDERS: BarcodeProvider[] = [...BARCODE_PROVIDERS]

export const BARCODE_PROVIDER_LABELS: Record<BarcodeProvider, string> = {
  discogs: 'Discogs',
  tower: 'Tower Records Japan',
  hmv: 'HMV Japan',
  yahoo: 'Yahoo Shopping'
}


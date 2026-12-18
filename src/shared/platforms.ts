import type { Platform } from './types'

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
 * Image-driven sources that need a chain cover. Only Xianyu belongs here now:
 * Taobao runs its own serial local-session 拍立淘 queue (see orchestrator /
 * main/taobao-search). Both start as soon as a usable cover arrives from the
 * chain, not after every text source settles.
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

import type { ListingPlatform } from './electron-api'
import type { TranslationKey } from './i18n'

/** Single source of truth for the platform dropdown and its labels. */
export const LISTING_PLATFORMS: readonly ListingPlatform[] = ['taobao', 'xianyu', 'discogs']

export const LISTING_PLATFORM_LABEL_KEYS: Record<ListingPlatform, TranslationKey> = {
  taobao: 'listing.accounts.taobao',
  xianyu: 'listing.accounts.xianyu',
  discogs: 'listing.accounts.discogs'
}

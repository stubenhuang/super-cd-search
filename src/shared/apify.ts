import type { ApifySettings } from './types'

/**
 * Defaults for the Apify search sources. Actor ids use the `~` form accepted by
 * the Apify REST API; slash-form ids entered in settings are normalized before
 * use. The sources stay disabled by default (they are not in
 * DEFAULT_SEARCH_PLATFORMS) and require a token.
 *
 * Taobao runs a Lens visual-matches chain (johnvc~google-lens-api, Limited
 * permissions) and resolves a release by comparing the Discogs cover with the
 * alicdn main image of a Taobao mirror listing. Xianyu is the legacy
 * reverse-image source. Both are paid.
 */
export const DEFAULT_APIFY_SETTINGS: ApifySettings = {
  token: '',
  lensActor: 'johnvc~google-lens-api',
  xianyuActor: 'zen-studio~goofish-xianyu-visual-search-scraper',
  num: 50,
  maxItems: 3,
  timeoutMs: 180_000
}

/** Lens `max_results` bounds: the actor bills at least 50 matches per image and caps at 400. */
export const LENS_MIN_RESULTS = 50
export const LENS_MAX_RESULTS = 400

/**
 * Actor ids from the retired keyword / reverse-image experiments. Reading the
 * settings migrates them to the Lens actor; a deliberately custom id is kept.
 */
const LEGACY_TAOBAO_ACTORS = [
  'zen-studio~taobao-search-scraper',
  'apivault_labs~1688-image-search',
  'dev00~taobao-reverse-image-search'
]

function normalizeActorId(value: string): string {
  return value.trim().replace(/\//g, '~')
}

/**
 * Merge saved config over defaults. Known legacy ids are migrated to the Lens
 * default without overwriting a custom id. `num` is normalized to the Lens
 * 50..400 range so the configured value is exactly the `max_results` sent to
 * the actor.
 */
export function resolveApifySettings(raw?: Partial<ApifySettings>): ApifySettings {
  const settings = { ...DEFAULT_APIFY_SETTINGS, ...raw }
  if (LEGACY_TAOBAO_ACTORS.includes(normalizeActorId(settings.lensActor))) {
    settings.lensActor = DEFAULT_APIFY_SETTINGS.lensActor
  }
  const num = Number(settings.num)
  settings.num = Number.isFinite(num)
    ? Math.min(LENS_MAX_RESULTS, Math.max(LENS_MIN_RESULTS, Math.round(num)))
    : DEFAULT_APIFY_SETTINGS.num
  return settings
}

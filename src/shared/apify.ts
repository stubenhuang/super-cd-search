import type { ApifySettings } from './types'

/**
 * Defaults for the only remaining Apify source: Xianyu reverse-image search.
 * Taobao no longer uses Apify — it runs a local-session 拍立淘 image search.
 * The source stays disabled by default (not in DEFAULT_SEARCH_PLATFORMS).
 */
export const DEFAULT_APIFY_SETTINGS: ApifySettings = {
  token: '',
  xianyuActor: 'zen-studio~goofish-xianyu-visual-search-scraper',
  maxItems: 3,
  timeoutMs: 180_000
}

/** Xianyu `maxItems` bounds. */
export const XIANYU_MIN_ITEMS = 1
export const XIANYU_MAX_ITEMS = 1500
/** Wall-clock bounds for one actor run. */
export const APIFY_MIN_TIMEOUT_MS = 10_000
export const APIFY_MAX_TIMEOUT_MS = 600_000

function normalizeActorId(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim().replace(/\//g, '~') : ''
  return text || fallback
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value)
  return Number.isFinite(num) ? Math.min(max, Math.max(min, Math.round(num))) : fallback
}

/**
 * Explicit field picking (not `{...raw}`): backups from the retired Lens era
 * still carry `lensActor` / `num`, and those must never leak into getSettings()
 * or a subsequent settings save.
 */
export function resolveApifySettings(raw?: Partial<ApifySettings> | null): ApifySettings {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    token: typeof source.token === 'string' ? source.token : '',
    xianyuActor: normalizeActorId(source.xianyuActor, DEFAULT_APIFY_SETTINGS.xianyuActor),
    maxItems: clamp(source.maxItems, XIANYU_MIN_ITEMS, XIANYU_MAX_ITEMS, DEFAULT_APIFY_SETTINGS.maxItems),
    timeoutMs: clamp(source.timeoutMs, APIFY_MIN_TIMEOUT_MS, APIFY_MAX_TIMEOUT_MS, DEFAULT_APIFY_SETTINGS.timeoutMs)
  }
}

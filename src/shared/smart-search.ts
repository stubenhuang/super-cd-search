import type { SmartSearchSettings, SmartSearchSite } from './types'

/**
 * Internal web sources behind the 智能搜索 channel. These are NOT search
 * platforms: the channel aggregates them into one `smartSearch` QueryResult.
 */
export const SMART_SEARCH_SITES = [
  'kojima', 'cdjapan', 'surugaya', 'yahoo', 'yahoo_closed', 'mercari'
] as const

export const SMART_SEARCH_SITE_LABELS: Record<SmartSearchSite, string> = {
  kojima: 'Kojima Rokuon',
  cdjapan: 'CDJapan',
  surugaya: '駿河屋',
  yahoo: 'Yahoo! オークション（进行中）',
  yahoo_closed: 'Yahoo! オークション（已结束）',
  mercari: 'メルカリ'
}

/** Sites the legacy `platformEnabled` shape knew about; newer sites stay opt-in. */
export const LEGACY_SMART_SEARCH_SITES: readonly SmartSearchSite[] = ['kojima', 'cdjapan']

/** An LLM-scored candidate below this confidence is discarded, never fetched. */
export const HIGH_CONFIDENCE_THRESHOLD = 0.7

export function isHighConfidence(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= HIGH_CONFIDENCE_THRESHOLD && value <= 1
}

export const DEFAULT_SMART_SEARCH_SETTINGS: SmartSearchSettings = {
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  sites: []
}

/** Only known sites, in canonical order, at most once each. */
function normalizeSites(value: unknown): SmartSearchSite[] {
  if (!Array.isArray(value)) return []
  return (SMART_SEARCH_SITES as readonly string[]).filter(
    site => value.includes(site)
  ) as SmartSearchSite[]
}

/**
 * Shape of the old `llm` setting, kept only for read-time compatibility.
 * It is never written back; the settings panel saves the new shape.
 */
interface LegacyLlmSettings {
  enabled?: boolean
  apiBaseUrl?: string
  apiKey?: string
  model?: string
  platformEnabled?: Partial<Record<SmartSearchSite, boolean>>
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}

/**
 * Resolve stored settings (new shape or the legacy `enabled`/`platformEnabled`
 * shape) into `SmartSearchSettings`. Never writes settings and never mutates
 * the input, so gating, the settings panel and the query pipeline all agree.
 */
export function resolveSmartSearchSettings(raw?: unknown): SmartSearchSettings {
  const record = (raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> & LegacyLlmSettings
    : null)

  const base: SmartSearchSettings = {
    apiBaseUrl: str(record?.apiBaseUrl, DEFAULT_SMART_SEARCH_SETTINGS.apiBaseUrl),
    apiKey: str(record?.apiKey, ''),
    model: str(record?.model, DEFAULT_SMART_SEARCH_SETTINGS.model),
    sites: []
  }

  if (!record) return base

  if (Array.isArray(record.sites)) {
    base.sites = normalizeSites(record.sites)
    return base
  }

  // Legacy `platformEnabled` used `!== false` semantics for each Japanese site;
  // an explicitly disabled LLM stays disabled (no sites selected).
  if (record.enabled === false) return base
  if (record.platformEnabled !== undefined || record.enabled !== undefined) {
    base.sites = LEGACY_SMART_SEARCH_SITES.filter(
      site => record.platformEnabled?.[site] !== false
    )
  }
  return base
}

/** OpenAI-compatible endpoint is usable: base URL, key and model are all set. */
export function isSmartSearchApiConfigured(settings?: SmartSearchSettings | null): boolean {
  return !!(
    settings?.apiBaseUrl?.trim() &&
    settings.apiKey?.trim() &&
    settings.model?.trim()
  )
}

/** At least one fetchable web source is selected. */
export function isSmartSearchSitesConfigured(settings?: SmartSearchSettings | null): boolean {
  return normalizeSites(settings?.sites).length > 0
}

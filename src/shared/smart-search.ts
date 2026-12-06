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

/** Fixed Tencent Cloud TokenHub (Guangzhou) OpenAI-compatible chat endpoint. */
export const SMART_SEARCH_LLM_ENDPOINT = 'https://tokenhub.tencentmaas.com/v1/chat/completions'
/** Fixed model: its default deep-thinking mode is disabled in LLMClient. */
export const SMART_SEARCH_LLM_MODEL = 'hy4-flash'

export const DEFAULT_SMART_SEARCH_SETTINGS: SmartSearchSettings = {
  apiKey: '',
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
 * It is never written back; the settings panel saves the new shape. The
 * endpoint/model fields are ignored now that both are fixed in code.
 */
interface LegacyLlmSettings {
  enabled?: boolean
  apiBaseUrl?: string
  apiKey?: string
  model?: string
  platformEnabled?: Partial<Record<SmartSearchSite, boolean>>
}

function str(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : ''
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
    apiKey: str(record?.apiKey),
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

/** The fixed endpoint is usable once its API key is set. */
export function isSmartSearchApiConfigured(settings?: SmartSearchSettings | null): boolean {
  return !!settings?.apiKey?.trim()
}

/** At least one fetchable web source is selected. */
export function isSmartSearchSitesConfigured(settings?: SmartSearchSettings | null): boolean {
  return normalizeSites(settings?.sites).length > 0
}

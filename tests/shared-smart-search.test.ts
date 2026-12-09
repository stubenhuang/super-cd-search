import { describe, it, expect } from 'vitest'
import {
  SMART_SEARCH_SITES,
  SMART_SEARCH_SITE_LABELS,
  SMART_SEARCH_LLM_ENDPOINT,
  SMART_SEARCH_LLM_MODEL,
  LEGACY_SMART_SEARCH_SITES,
  SMART_SEARCH_SITE_KINDS,
  HIGH_CONFIDENCE_THRESHOLD,
  isHighConfidence,
  DEFAULT_SMART_SEARCH_SETTINGS,
  DEFAULT_SMART_SEARCH_TIMEOUT_MS,
  SMART_SEARCH_TIMEOUT_MIN_MS,
  SMART_SEARCH_TIMEOUT_MAX_MS,
  normalizeSmartSearchTimeoutMs,
  resolveSmartSearchSettings,
  isSmartSearchApiConfigured,
  isSmartSearchSitesConfigured
} from '../src/shared/smart-search'
import type { SmartSearchSettings } from '../src/shared/types'

const configured: SmartSearchSettings = {
  apiKey: 'secret',
  sites: ['kojima', 'cdjapan'],
  timeoutMs: DEFAULT_SMART_SEARCH_TIMEOUT_MS
}

describe('smart-search constants', () => {
  it('lists the selectable web sites in canonical order with labels', () => {
    expect(SMART_SEARCH_SITES).toEqual(['kojima', 'cdjapan', 'neowing', 'yahooJina', 'ndl'])
    for (const site of SMART_SEARCH_SITES) {
      expect(SMART_SEARCH_SITE_LABELS[site]).toBeTypeOf('string')
      expect(SMART_SEARCH_SITE_KINDS[site]).toBeTypeOf('string')
    }
    expect(SMART_SEARCH_SITE_LABELS.kojima).toBe('Kojima Rokuon')
    expect(SMART_SEARCH_SITE_LABELS.cdjapan).toBe('CDJapan')
    expect(LEGACY_SMART_SEARCH_SITES).toEqual(['kojima', 'cdjapan'])
  })

  it('defaults to no sites, no API key and a 30s total timeout', () => {
    expect(DEFAULT_SMART_SEARCH_SETTINGS).toEqual({
      apiKey: '', sites: [], timeoutMs: 30000
    })
    expect(DEFAULT_SMART_SEARCH_TIMEOUT_MS).toBe(30000)
    expect(SMART_SEARCH_TIMEOUT_MIN_MS).toBe(10000)
    expect(SMART_SEARCH_TIMEOUT_MAX_MS).toBe(120000)
    expect(SMART_SEARCH_LLM_ENDPOINT).toBe('https://tokenhub.tencentmaas.com/v1/chat/completions')
    expect(SMART_SEARCH_LLM_MODEL).toBe('hy4-flash')
    expect(isSmartSearchSitesConfigured(DEFAULT_SMART_SEARCH_SETTINGS)).toBe(false)
    expect(isSmartSearchApiConfigured(DEFAULT_SMART_SEARCH_SETTINGS)).toBe(false)
  })
})

describe('normalizeSmartSearchTimeoutMs', () => {
  it('falls back to the 30s default for missing or non-numeric values', () => {
    for (const value of [undefined, null, '45', NaN, Infinity, -Infinity, [], {}, true, () => 45]) {
      expect(normalizeSmartSearchTimeoutMs(value)).toBe(30000)
    }
  })

  it('rounds and clamps to 10–120 seconds', () => {
    expect(normalizeSmartSearchTimeoutMs(9_999)).toBe(10000)
    expect(normalizeSmartSearchTimeoutMs(0)).toBe(10000)
    expect(normalizeSmartSearchTimeoutMs(120_001)).toBe(120000)
    expect(normalizeSmartSearchTimeoutMs(1e9)).toBe(120000)
    expect(normalizeSmartSearchTimeoutMs(44_600)).toBe(44600)
    expect(normalizeSmartSearchTimeoutMs(30_000.6)).toBe(30001)
  })
})

describe('isHighConfidence', () => {
  it('accepts the threshold, one and values in between', () => {
    expect(HIGH_CONFIDENCE_THRESHOLD).toBe(0.7)
    expect(isHighConfidence(0.7)).toBe(true)
    expect(isHighConfidence(0.85)).toBe(true)
    expect(isHighConfidence(1)).toBe(true)
  })

  it('rejects anything below the threshold or out of range', () => {
    expect(isHighConfidence(0.6999)).toBe(false)
    expect(isHighConfidence(0)).toBe(false)
    expect(isHighConfidence(-1)).toBe(false)
    expect(isHighConfidence(1.0001)).toBe(false)
    expect(isHighConfidence(2)).toBe(false)
  })

  it('rejects NaN, Infinity and non-numbers', () => {
    expect(isHighConfidence(NaN)).toBe(false)
    expect(isHighConfidence(Infinity)).toBe(false)
    expect(isHighConfidence(-Infinity)).toBe(false)
    expect(isHighConfidence('0.8')).toBe(false)
    expect(isHighConfidence(null)).toBe(false)
    expect(isHighConfidence(undefined)).toBe(false)
  })
})

describe('resolveSmartSearchSettings', () => {
  it('returns defaults for missing or non-object input', () => {
    for (const raw of [undefined, null, 'llm', 42, true, [], () => ({}), ['kojima']]) {
      expect(resolveSmartSearchSettings(raw)).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    }
  })

  it('resolves a complete new-shape settings object', () => {
    expect(resolveSmartSearchSettings(configured)).toEqual(configured)
  })

  it('projects old shapes to key + folded sites, leaving unknown fields out', () => {
    expect(resolveSmartSearchSettings({
      apiBaseUrl: '   ',
      apiKey: '',
      model: 42,
      sites: [],
      enabled: true,
      platformEnabled: { kojima: false }
    })).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    expect(resolveSmartSearchSettings({
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'legacy-key',
      model: 'gpt-test',
      enabled: true,
      platformEnabled: { cdjapan: false }
    })).toEqual({ ...DEFAULT_SMART_SEARCH_SETTINGS, apiKey: 'legacy-key', sites: ['kojima'] })
  })

  it('normalizes sites to canonical order, de-duplicates and drops unknown ids', () => {
    expect(resolveSmartSearchSettings({
      ...configured,
      sites: ['cdjapan', 'kojima', 'cdjapan', 'retired', 42]
    }).sites).toEqual(['kojima', 'cdjapan'])
    expect(resolveSmartSearchSettings({
      ...configured,
      sites: ['surugaya', 'kojima', 'cdjapan', 'yahoo', 'mercari']
    }).sites).toEqual(['kojima', 'cdjapan'])
  })

  it('accepts an empty site array as an explicitly disabled channel', () => {
    expect(resolveSmartSearchSettings({ ...configured, sites: [] }).sites).toEqual([])
    // An explicitly present array wins over legacy switches.
    expect(resolveSmartSearchSettings({
      ...configured,
      sites: [],
      enabled: true,
      platformEnabled: { kojima: true, cdjapan: true }
    }).sites).toEqual([])
  })

  it('ignores legacy enabled/platformEnabled when the new sites array exists', () => {
    expect(resolveSmartSearchSettings({
      ...configured,
      sites: ['cdjapan'],
      enabled: false,
      platformEnabled: { kojima: false, cdjapan: false }
    })).toEqual({ ...configured, sites: ['cdjapan'] })
  })

  it('folds the legacy platformEnabled shape into sites using !== false semantics', () => {
    expect(resolveSmartSearchSettings({
      apiKey: 'legacy-key',
      enabled: true,
      platformEnabled: { kojima: true, cdjapan: false, discogs: false }
    })).toEqual({
      ...DEFAULT_SMART_SEARCH_SETTINGS,
      apiKey: 'legacy-key',
      sites: ['kojima']
    })
    expect(resolveSmartSearchSettings({ enabled: true, platformEnabled: {} }).sites)
      .toEqual(['kojima', 'cdjapan'])
    expect(resolveSmartSearchSettings({ enabled: true, platformEnabled: undefined }).sites)
      .toEqual(['kojima', 'cdjapan'])
  })

  it('treats a legacy enabled:true without platformEnabled as the legacy sites', () => {
    expect(resolveSmartSearchSettings({ enabled: true }).sites).toEqual(['kojima', 'cdjapan'])
    expect(resolveSmartSearchSettings({ enabled: true, sites: 'kojima' }).sites).toEqual(['kojima', 'cdjapan'])
    // New sites are never implied by the legacy shape, even when mentioned.
    expect(resolveSmartSearchSettings({
      enabled: true,
      platformEnabled: { kojima: false, surugaya: true, mercari: true }
    }).sites).toEqual(['cdjapan'])
  })

  it('keeps no sites when the LLM was explicitly disabled', () => {
    expect(resolveSmartSearchSettings({ enabled: false }).sites).toEqual([])
    expect(resolveSmartSearchSettings({ enabled: false, platformEnabled: { kojima: true } }).sites).toEqual([])
  })

  it('returns an independent object and never mutates the input', () => {
    const raw = {
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: configured.apiKey,
      model: 'model-x',
      sites: ['cdjapan', 'kojima', 'unknown']
    }
    const snapshot = { ...raw, sites: [...raw.sites] }
    const resolved = resolveSmartSearchSettings(raw)

    expect(resolved).not.toBe(raw)
    expect(resolved.sites).not.toBe(raw.sites)
    expect(resolved).toEqual({ ...DEFAULT_SMART_SEARCH_SETTINGS, apiKey: 'secret', sites: ['kojima', 'cdjapan'] })
    expect(raw).toEqual(snapshot)
    resolved.sites.push('kojima')
    expect(raw).toEqual(snapshot)
  })

  it('resolves the timeout on every legacy / early-return branch', () => {
    expect(resolveSmartSearchSettings({ enabled: false, timeoutMs: 45000 }).timeoutMs).toBe(45000)
    expect(resolveSmartSearchSettings({ sites: ['kojima'], timeoutMs: 45000 }).timeoutMs).toBe(45000)
    expect(resolveSmartSearchSettings({ enabled: true, platformEnabled: {}, timeoutMs: 0 }).timeoutMs)
      .toBe(10000)
    expect(resolveSmartSearchSettings(undefined).timeoutMs).toBe(30000)
  })

  it('normalizes a custom timeout without mutating the input', () => {
    const raw = { ...configured, timeoutMs: 150000 }
    expect(resolveSmartSearchSettings(raw)).toEqual({ ...configured, timeoutMs: 120000 })
    expect(raw.timeoutMs).toBe(150000)
  })
})

describe('isSmartSearchApiConfigured', () => {
  it('requires only a non-blank API key', () => {
    expect(isSmartSearchApiConfigured(configured)).toBe(true)
    expect(isSmartSearchApiConfigured({ ...configured, sites: [] })).toBe(true)
    expect(isSmartSearchApiConfigured({ ...configured, apiKey: '' })).toBe(false)
    expect(isSmartSearchApiConfigured({ ...configured, apiKey: '  ' })).toBe(false)
  })

  it('tolerates a missing settings object', () => {
    expect(isSmartSearchApiConfigured(undefined)).toBe(false)
    expect(isSmartSearchApiConfigured(null)).toBe(false)
    expect(isSmartSearchApiConfigured({} as never)).toBe(false)
  })
})

describe('isSmartSearchSitesConfigured', () => {
  it('requires at least one known, fetchable site', () => {
    expect(isSmartSearchSitesConfigured(configured)).toBe(true)
    expect(isSmartSearchSitesConfigured({ ...configured, sites: ['cdjapan', 'cdjapan'] })).toBe(true)
    expect(isSmartSearchSitesConfigured({ ...configured, sites: [] })).toBe(false)
    expect(isSmartSearchSitesConfigured({ ...configured, sites: ['unknown'] as never })).toBe(false)
    expect(isSmartSearchSitesConfigured({ ...configured, sites: 'kojima' as never })).toBe(false)
  })

  it('tolerates a missing settings object', () => {
    expect(isSmartSearchSitesConfigured(undefined)).toBe(false)
    expect(isSmartSearchSitesConfigured(null)).toBe(false)
    expect(isSmartSearchSitesConfigured({} as never)).toBe(false)
  })
})

import { describe, it, expect } from 'vitest'
import {
  SMART_SEARCH_SITES,
  SMART_SEARCH_SITE_LABELS,
  LEGACY_SMART_SEARCH_SITES,
  HIGH_CONFIDENCE_THRESHOLD,
  isHighConfidence,
  DEFAULT_SMART_SEARCH_SETTINGS,
  resolveSmartSearchSettings,
  isSmartSearchApiConfigured,
  isSmartSearchSitesConfigured
} from '../src/shared/smart-search'
import type { SmartSearchSettings } from '../src/shared/types'

const configured: SmartSearchSettings = {
  apiBaseUrl: 'https://api.example.com/v1',
  apiKey: 'secret',
  model: 'model-x',
  sites: ['kojima', 'cdjapan']
}

describe('smart-search constants', () => {
  it('lists the internal web sites in canonical order with labels', () => {
    expect(SMART_SEARCH_SITES).toEqual([
      'kojima', 'cdjapan', 'surugaya', 'yahoo', 'yahoo_closed', 'mercari'
    ])
    expect(Object.keys(SMART_SEARCH_SITE_LABELS)).toEqual([...SMART_SEARCH_SITES])
    expect(SMART_SEARCH_SITE_LABELS.kojima).toBe('Kojima Rokuon')
    expect(SMART_SEARCH_SITE_LABELS.cdjapan).toBe('CDJapan')
    expect(SMART_SEARCH_SITE_LABELS.surugaya).toBe('駿河屋')
    expect(SMART_SEARCH_SITE_LABELS.yahoo).not.toBe(SMART_SEARCH_SITE_LABELS.yahoo_closed)
    expect(LEGACY_SMART_SEARCH_SITES).toEqual(['kojima', 'cdjapan'])
  })

  it('defaults to no sites and a ready-to-edit OpenAI-compatible endpoint', () => {
    expect(DEFAULT_SMART_SEARCH_SETTINGS).toEqual({
      apiBaseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-4o-mini',
      sites: []
    })
    expect(isSmartSearchSitesConfigured(DEFAULT_SMART_SEARCH_SETTINGS)).toBe(false)
    expect(isSmartSearchApiConfigured(DEFAULT_SMART_SEARCH_SETTINGS)).toBe(false)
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

  it('fills defaults for missing or blank strings while keeping unknown fields out', () => {
    expect(resolveSmartSearchSettings({
      apiBaseUrl: '   ',
      apiKey: '',
      model: 42,
      sites: [],
      enabled: true,
      platformEnabled: { kojima: false }
    })).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    expect(resolveSmartSearchSettings({ model: 'custom' })).toEqual({
      ...DEFAULT_SMART_SEARCH_SETTINGS,
      model: 'custom'
    })
  })

  it('normalizes sites to canonical order, de-duplicates and drops unknown ids', () => {
    expect(resolveSmartSearchSettings({
      ...configured,
      sites: ['cdjapan', 'kojima', 'cdjapan', 'retired', 42]
    }).sites).toEqual(['kojima', 'cdjapan'])
    expect(resolveSmartSearchSettings({
      ...configured,
      sites: ['mercari', 'surugaya', 'yahoo_closed', 'yahoo', 'kojima', 'surugaya']
    }).sites).toEqual(['kojima', 'surugaya', 'yahoo', 'yahoo_closed', 'mercari'])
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
      apiBaseUrl: configured.apiBaseUrl,
      apiKey: configured.apiKey,
      model: configured.model,
      sites: ['cdjapan', 'kojima', 'unknown']
    }
    const snapshot = { ...raw, sites: [...raw.sites] }
    const resolved = resolveSmartSearchSettings(raw)

    expect(resolved).not.toBe(raw)
    expect(resolved.sites).not.toBe(raw.sites)
    expect(raw).toEqual(snapshot)
    resolved.sites.push('kojima')
    expect(raw).toEqual(snapshot)
  })
})

describe('isSmartSearchApiConfigured', () => {
  it('requires base URL, key and model to all be non-blank', () => {
    expect(isSmartSearchApiConfigured(configured)).toBe(true)
    expect(isSmartSearchApiConfigured({ ...configured, sites: [] })).toBe(true)
    expect(isSmartSearchApiConfigured({ ...configured, apiBaseUrl: '' })).toBe(false)
    expect(isSmartSearchApiConfigured({ ...configured, apiBaseUrl: '  ' })).toBe(false)
    expect(isSmartSearchApiConfigured({ ...configured, apiKey: '' })).toBe(false)
    expect(isSmartSearchApiConfigured({ ...configured, apiKey: '  ' })).toBe(false)
    expect(isSmartSearchApiConfigured({ ...configured, model: '  ' })).toBe(false)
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

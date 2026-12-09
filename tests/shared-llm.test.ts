import { describe, it, expect } from 'vitest'
import {
  DEFAULT_SMART_SEARCH_SETTINGS,
  SMART_SEARCH_LLM_ENDPOINT,
  SMART_SEARCH_LLM_MODEL,
  SMART_SEARCH_SITES,
  LEGACY_SMART_SEARCH_SITES,
  isSmartSearchApiConfigured,
  isSmartSearchSitesConfigured,
  resolveSmartSearchSettings
} from '../src/shared/smart-search'
import type { SmartSearchSettings } from '../src/shared/types'

/** New `llm` shape: an API key, the sites it may fetch and one total timeout. */
function smartSettings(overrides: Partial<SmartSearchSettings> = {}): SmartSearchSettings {
  return {
    ...DEFAULT_SMART_SEARCH_SETTINGS,
    apiKey: 'sk-test',
    sites: ['kojima', 'cdjapan'],
    ...overrides
  }
}

describe('智能搜索配置门槛（原 isLlmConfigured 的替代）', () => {
  it('accepts a fully configured endpoint with at least one selected site', () => {
    const settings = smartSettings()
    expect(isSmartSearchApiConfigured(settings)).toBe(true)
    expect(isSmartSearchSitesConfigured(settings)).toBe(true)
  })

  it('rejects undefined and null settings', () => {
    expect(isSmartSearchApiConfigured(undefined)).toBe(false)
    expect(isSmartSearchApiConfigured(null)).toBe(false)
    expect(isSmartSearchSitesConfigured(undefined)).toBe(false)
    expect(isSmartSearchSitesConfigured(null)).toBe(false)
    expect(resolveSmartSearchSettings(undefined)).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    expect(resolveSmartSearchSettings(null)).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
  })

  it('rejects a blank API key', () => {
    expect(isSmartSearchApiConfigured(smartSettings({ apiKey: '' }))).toBe(false)
    expect(isSmartSearchApiConfigured(smartSettings({ apiKey: '   ' }))).toBe(false)
  })

  it('rejects a usable endpoint with no fetchable web source', () => {
    expect(isSmartSearchApiConfigured(smartSettings({ sites: [] }))).toBe(true)
    expect(isSmartSearchSitesConfigured(smartSettings({ sites: [] }))).toBe(false)
    expect(isSmartSearchSitesConfigured(smartSettings({ sites: ['unknown' as SmartSearchSettings['sites'][number]] }))).toBe(false)
  })
})

describe('智能搜索设置解析：新/旧形状规范化', () => {
  it('reads the stored shape and normalizes sites in canonical order, once each', () => {
    expect(resolveSmartSearchSettings({
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-test',
      sites: ['cdjapan', 'kojima', 'cdjapan', 'unknown']
    })).toEqual({
      ...DEFAULT_SMART_SEARCH_SETTINGS,
      apiKey: 'sk-test',
      sites: ['kojima', 'cdjapan']
    })
  })

  it('falls back to defaults for garbage input and never mutates the stored value', () => {
    expect(resolveSmartSearchSettings(42)).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    expect(resolveSmartSearchSettings(['kojima'])).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    const legacy = { enabled: true, apiKey: 'sk-legacy' }
    const resolved = resolveSmartSearchSettings(legacy)
    expect(resolved).toEqual({
      ...DEFAULT_SMART_SEARCH_SETTINGS,
      apiKey: 'sk-legacy',
      sites: LEGACY_SMART_SEARCH_SITES
    })
    expect(legacy).toEqual({ enabled: true, apiKey: 'sk-legacy' })
  })

  it('maps the legacy enabled/platformEnabled shape without writing settings', () => {
    expect(resolveSmartSearchSettings({ enabled: true }).sites).toEqual(['kojima', 'cdjapan'])
    expect(resolveSmartSearchSettings({ enabled: false }).sites).toEqual([])
    expect(resolveSmartSearchSettings({ enabled: true, platformEnabled: { cdjapan: false } }).sites)
      .toEqual(['kojima'])
    expect(resolveSmartSearchSettings({ platformEnabled: { kojima: false, cdjapan: false } }).sites)
      .toEqual([])
    expect(isSmartSearchSitesConfigured(resolveSmartSearchSettings({ enabled: false }))).toBe(false)
  })

  it('uses fixed endpoint/model constants but still requires an API key', () => {
    const resolved = resolveSmartSearchSettings({ apiBaseUrl: '  ', model: '' })
    expect(resolved).toEqual(DEFAULT_SMART_SEARCH_SETTINGS)
    expect(SMART_SEARCH_LLM_ENDPOINT).toBe('https://tokenhub.tencentmaas.com/v1/chat/completions')
    expect(SMART_SEARCH_LLM_MODEL).toBe('hy4-flash')
    expect(isSmartSearchApiConfigured(resolved)).toBe(false)
  })
})

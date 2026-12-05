import { describe, it, expect } from 'vitest'
import {
  LLM_SEARCH_PLATFORMS,
  isLlmSearchPlatform,
  isProxyConfigured,
  isLlmPlatformEnabled,
  isSearchSourceAvailable,
  searchSourceUnavailableReason,
  filterAllowedPlatforms,
  type GateSettings
} from '../src/shared/search-sources'
import { PLATFORMS } from '../src/shared/platforms'

const llm = {
  enabled: true,
  apiBaseUrl: 'https://api.example.com/v1',
  apiKey: 'key',
  model: 'model',
  platformEnabled: {
    discogs: true, ebay: true, kojima: true, hmv: true,
    yahoo: true, cdjapan: true, tower: true
  }
}

const openGate: GateSettings = {
  llm,
  proxyEnabled: true,
  proxyHost: '127.0.0.1',
  proxyPort: 1080
}

describe('LLM search platform set', () => {
  it('holds the five Japanese sources in canonical order', () => {
    expect(LLM_SEARCH_PLATFORMS).toEqual(['kojima', 'hmv', 'yahoo', 'cdjapan', 'tower'])
    expect(PLATFORMS.filter(isLlmSearchPlatform)).toEqual([...LLM_SEARCH_PLATFORMS])
    expect(isLlmSearchPlatform('discogs')).toBe(false)
  })
})

describe('gate predicates', () => {
  it('requires the switch, host and port for the proxy', () => {
    expect(isProxyConfigured(openGate)).toBe(true)
    expect(isProxyConfigured({ ...openGate, proxyEnabled: false })).toBe(false)
    expect(isProxyConfigured({ ...openGate, proxyHost: '' })).toBe(false)
    expect(isProxyConfigured({ ...openGate, proxyPort: undefined })).toBe(false)
  })

  it('requires LLM wiring plus the per-platform switch', () => {
    expect(isLlmPlatformEnabled(openGate, 'tower')).toBe(true)
    expect(isLlmPlatformEnabled({ ...openGate, llm: undefined }, 'tower')).toBe(false)
    expect(isLlmPlatformEnabled({ ...openGate, llm: { ...llm, apiKey: '' } }, 'tower')).toBe(false)
    expect(isLlmPlatformEnabled({
      ...openGate,
      llm: { ...llm, platformEnabled: { ...llm.platformEnabled, tower: false } }
    }, 'tower')).toBe(false)
    // A missing platformEnabled field is treated as "all enabled" (enrich semantics).
    expect(isLlmPlatformEnabled({ ...openGate, llm: { ...llm, platformEnabled: undefined } as never }, 'tower')).toBe(true)
  })

  it('reports the specific reason for an unavailable source', () => {
    expect(searchSourceUnavailableReason('cdjapan', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('discogs', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('cdjapan', { ...openGate, llm: undefined })).toBe('llm_disabled')
    expect(searchSourceUnavailableReason('cdjapan', {
      ...openGate,
      llm: { ...llm, platformEnabled: { ...llm.platformEnabled, cdjapan: false } }
    })).toBe('llm_platform_disabled')
    expect(searchSourceUnavailableReason('cdjapan', { ...openGate, proxyHost: '' })).toBe('proxy_disabled')
    expect(isSearchSourceAvailable('discogs', { ...openGate, llm: undefined })).toBe(true)
  })
})

describe('filterAllowedPlatforms', () => {
  it('keeps canonical order, de-duplicates and drops unknown ids', () => {
    const input = ['tower', 'discogs', 'kojima', 'discogs', 'old-channel' as never]
    expect(filterAllowedPlatforms(input, openGate)).toEqual(['discogs', 'kojima', 'tower'])
    expect(input).toEqual(['tower', 'discogs', 'kojima', 'discogs', 'old-channel'])
  })

  it('is a read-only projection: closing and reopening switches preserves selection', () => {
    const selected = [...PLATFORMS]
    const closed: GateSettings = { ...openGate, proxyEnabled: false }

    expect(filterAllowedPlatforms(selected, closed)).toEqual(['discogs', 'ebay', 'xianyu', 'taobao'])
    expect(filterAllowedPlatforms(selected, openGate)).toEqual([...PLATFORMS])
    expect(selected).toEqual([...PLATFORMS])
  })

  it('drops only the disabled platform', () => {
    const gate: GateSettings = {
      ...openGate,
      llm: { ...llm, platformEnabled: { ...llm.platformEnabled, cdjapan: false } }
    }
    expect(filterAllowedPlatforms([...PLATFORMS], gate)).toEqual(
      PLATFORMS.filter(p => p !== 'cdjapan')
    )
  })

  it('returns an empty list when nothing is allowed', () => {
    expect(filterAllowedPlatforms(['kojima'], { ...openGate, llm: undefined })).toEqual([])
  })
})

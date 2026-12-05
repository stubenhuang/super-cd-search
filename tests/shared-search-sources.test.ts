import { describe, it, expect } from 'vitest'
import {
  CREDENTIAL_SEARCH_PLATFORMS,
  LLM_SEARCH_PLATFORMS,
  isCredentialSearchPlatform,
  isLlmSearchPlatform,
  isDiscogsConfigured,
  isEbayConfigured,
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
    discogs: true, ebay: true, kojima: true, cdjapan: true
  }
}

const openGate: GateSettings = {
  llm,
  proxyEnabled: true,
  proxyHost: '127.0.0.1',
  proxyPort: 1080,
  discogsToken: 'discogs-token',
  ebayClientId: 'ebay-id',
  ebayClientSecret: 'ebay-secret'
}

describe('LLM search platform set', () => {
  it('holds the two Japanese sources in canonical order', () => {
    expect(LLM_SEARCH_PLATFORMS).toEqual(['kojima', 'cdjapan'])
    expect(PLATFORMS.filter(isLlmSearchPlatform)).toEqual([...LLM_SEARCH_PLATFORMS])
    expect(isLlmSearchPlatform('discogs')).toBe(false)
  })
})

describe('credential-gated platform set', () => {
  it('holds exactly the two official-API sources', () => {
    expect(CREDENTIAL_SEARCH_PLATFORMS).toEqual(['discogs', 'ebay'])
    expect(PLATFORMS.filter(isCredentialSearchPlatform)).toEqual([...CREDENTIAL_SEARCH_PLATFORMS])
    expect(isCredentialSearchPlatform('kojima')).toBe(false)
  })

  it('requires a non-blank Discogs token', () => {
    expect(isDiscogsConfigured(openGate)).toBe(true)
    expect(isDiscogsConfigured({ ...openGate, discogsToken: undefined })).toBe(false)
    expect(isDiscogsConfigured({ ...openGate, discogsToken: '   ' })).toBe(false)
  })

  it('requires both halves of the eBay OAuth pair', () => {
    expect(isEbayConfigured(openGate)).toBe(true)
    expect(isEbayConfigured({ ...openGate, ebayClientId: '' })).toBe(false)
    expect(isEbayConfigured({ ...openGate, ebayClientSecret: undefined })).toBe(false)
    expect(isEbayConfigured({ ...openGate, ebayClientSecret: '  ' })).toBe(false)
  })

  it('reports the specific reason and leaves the LLM sources alone', () => {
    expect(searchSourceUnavailableReason('discogs', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('ebay', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('discogs', { ...openGate, discogsToken: undefined })).toBe('discogs_no_token')
    expect(searchSourceUnavailableReason('ebay', { ...openGate, ebayClientId: '' })).toBe('ebay_no_credentials')
    expect(isSearchSourceAvailable('discogs', { ...openGate, discogsToken: undefined })).toBe(false)
    expect(isSearchSourceAvailable('ebay', { ...openGate, ebayClientSecret: '' })).toBe(false)
    // Credentials never affect the LLM/proxy-gated platforms.
    expect(searchSourceUnavailableReason('cdjapan', { ...openGate, discogsToken: undefined })).toBeNull()
    expect(searchSourceUnavailableReason('kojima', { ...openGate, ebayClientId: '' })).toBeNull()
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
    expect(isLlmPlatformEnabled(openGate, 'cdjapan')).toBe(true)
    expect(isLlmPlatformEnabled({ ...openGate, llm: undefined }, 'cdjapan')).toBe(false)
    expect(isLlmPlatformEnabled({ ...openGate, llm: { ...llm, apiKey: '' } }, 'cdjapan')).toBe(false)
    expect(isLlmPlatformEnabled({
      ...openGate,
      llm: { ...llm, platformEnabled: { ...llm.platformEnabled, cdjapan: false } }
    }, 'cdjapan')).toBe(false)
    // A missing platformEnabled field is treated as "all enabled" (enrich semantics).
    expect(isLlmPlatformEnabled({ ...openGate, llm: { ...llm, platformEnabled: undefined } as never }, 'cdjapan')).toBe(true)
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
    const input = ['cdjapan', 'discogs', 'kojima', 'discogs', 'old-channel' as never]
    expect(filterAllowedPlatforms(input, openGate)).toEqual(['discogs', 'kojima', 'cdjapan'])
    expect(input).toEqual(['cdjapan', 'discogs', 'kojima', 'discogs', 'old-channel'])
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

  it('drops API sources whose credentials are missing and restores them when filled', () => {
    const selected = [...PLATFORMS]
    const missing: GateSettings = { ...openGate, discogsToken: '', ebayClientSecret: undefined }

    expect(filterAllowedPlatforms(selected, missing)).toEqual(['kojima', 'cdjapan', 'xianyu', 'taobao'])
    expect(filterAllowedPlatforms(['discogs', 'ebay'], missing)).toEqual([])
    expect(filterAllowedPlatforms(selected, openGate)).toEqual([...PLATFORMS])
    // A read-only projection: the persisted selection is never mutated.
    expect(selected).toEqual([...PLATFORMS])
  })
})

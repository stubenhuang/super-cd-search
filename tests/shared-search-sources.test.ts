import { describe, it, expect } from 'vitest'
import {
  CREDENTIAL_SEARCH_PLATFORMS,
  isCredentialSearchPlatform,
  isDiscogsConfigured,
  isEbayConfigured,
  isProxyConfigured,
  isSearchSourceAvailable,
  searchSourceUnavailableReason,
  filterAllowedPlatforms,
  type GateSettings
} from '../src/shared/search-sources'
import { PLATFORMS } from '../src/shared/platforms'
import { SMART_SEARCH_SITES } from '../src/shared/smart-search'
import type { Platform, SmartSearchSettings } from '../src/shared/types'

const llm: SmartSearchSettings = {
  apiKey: 'key',
  sites: ['kojima', 'cdjapan']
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

describe('smart-search web sites', () => {
  it('holds the six Japanese sources in canonical order, outside PLATFORMS', () => {
    expect([...SMART_SEARCH_SITES]).toEqual([
      'kojima', 'cdjapan', 'surugaya', 'yahoo', 'yahoo_closed', 'mercari'
    ])
    expect(PLATFORMS.filter(p => SMART_SEARCH_SITES.includes(p as never))).toEqual([])
    expect(isCredentialSearchPlatform('smartSearch')).toBe(false)
  })
})

describe('credential-gated platform set', () => {
  it('holds exactly the two official-API sources', () => {
    expect(CREDENTIAL_SEARCH_PLATFORMS).toEqual(['discogs', 'ebay'])
    expect(PLATFORMS.filter(isCredentialSearchPlatform)).toEqual([...CREDENTIAL_SEARCH_PLATFORMS])
    expect(isCredentialSearchPlatform('smartSearch')).toBe(false)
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

  it('reports the specific reason and leaves the smart-search channel alone', () => {
    expect(searchSourceUnavailableReason('discogs', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('ebay', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('discogs', { ...openGate, discogsToken: undefined })).toBe('discogs_no_token')
    expect(searchSourceUnavailableReason('ebay', { ...openGate, ebayClientId: '' })).toBe('ebay_no_credentials')
    expect(isSearchSourceAvailable('discogs', { ...openGate, discogsToken: undefined })).toBe(false)
    expect(isSearchSourceAvailable('ebay', { ...openGate, ebayClientSecret: '' })).toBe(false)
    // Credentials never affect the smart-search channel.
    expect(searchSourceUnavailableReason('smartSearch', { ...openGate, discogsToken: undefined })).toBeNull()
    expect(searchSourceUnavailableReason('smartSearch', { ...openGate, ebayClientId: '' })).toBeNull()
  })
})

describe('gate predicates', () => {
  it('requires the switch, host and port for the proxy', () => {
    expect(isProxyConfigured(openGate)).toBe(true)
    expect(isProxyConfigured({ ...openGate, proxyEnabled: false })).toBe(false)
    expect(isProxyConfigured({ ...openGate, proxyHost: '' })).toBe(false)
    expect(isProxyConfigured({ ...openGate, proxyPort: undefined })).toBe(false)
  })

  it('requires only the smart-search API key', () => {
    expect(searchSourceUnavailableReason('smartSearch', openGate)).toBeNull()
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: undefined })).toBe(false)
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: { ...llm, apiKey: '' } })).toBe(false)
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: { ...llm, apiKey: '  ' } })).toBe(false)
    // Legacy endpoint/model fields left in storage must not affect the gate.
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: {
      ...llm, apiBaseUrl: '', model: ''
    } as never })).toBe(true)
  })

  it('requires at least one selected smart-search site', () => {
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: { ...llm, sites: [] } })).toBe(false)
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: { ...llm, sites: ['unknown-site'] as never } })).toBe(false)
    expect(isSearchSourceAvailable('smartSearch', { ...openGate, llm: { ...llm, sites: ['cdjapan'] } })).toBe(true)
  })

  it('reports the specific reason for an unavailable source, in api/sites/proxy order', () => {
    expect(searchSourceUnavailableReason('smartSearch', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('discogs', openGate)).toBeNull()
    expect(searchSourceUnavailableReason('smartSearch', { ...openGate, llm: undefined })).toBe('smart_no_api')
    expect(searchSourceUnavailableReason('smartSearch', { ...openGate, llm: { ...llm, apiKey: '' } })).toBe('smart_no_api')
    expect(searchSourceUnavailableReason('smartSearch', { ...openGate, llm: { ...llm, sites: [] } })).toBe('smart_no_sites')
    expect(searchSourceUnavailableReason('smartSearch', { ...openGate, proxyHost: '' })).toBe('proxy_disabled')
    // The first failing condition wins even when several are broken at once.
    expect(searchSourceUnavailableReason('smartSearch', {
      ...openGate, llm: undefined, proxyEnabled: false
    })).toBe('smart_no_api')
    expect(searchSourceUnavailableReason('smartSearch', {
      ...openGate, llm: { ...llm, sites: [] }, proxyEnabled: false
    })).toBe('smart_no_sites')
    expect(isSearchSourceAvailable('discogs', { ...openGate, llm: undefined })).toBe(true)
  })
})

describe('filterAllowedPlatforms', () => {
  it('keeps canonical order, de-duplicates and drops unknown ids', () => {
    const input: Platform[] = ['taobao', 'discogs', 'smartSearch', 'discogs', 'kojima' as never, 'old-channel' as never]
    expect(filterAllowedPlatforms(input, openGate)).toEqual(['discogs', 'smartSearch', 'taobao'])
    expect(input).toEqual(['taobao', 'discogs', 'smartSearch', 'discogs', 'kojima', 'old-channel'])
  })

  it('is a read-only projection: closing and reopening switches preserves selection', () => {
    const selected = [...PLATFORMS]
    const closed: GateSettings = { ...openGate, proxyEnabled: false }

    expect(filterAllowedPlatforms(selected, closed)).toEqual(['discogs', 'ebay', 'xianyu', 'taobao'])
    expect(filterAllowedPlatforms(selected, openGate)).toEqual([...PLATFORMS])
    expect(selected).toEqual([...PLATFORMS])
  })

  it('drops only the smart-search channel when no site is selected', () => {
    const gate: GateSettings = { ...openGate, llm: { ...llm, sites: [] } }
    expect(filterAllowedPlatforms([...PLATFORMS], gate)).toEqual(
      PLATFORMS.filter(p => p !== 'smartSearch')
    )
  })

  it('returns an empty list when nothing is allowed', () => {
    expect(filterAllowedPlatforms(['smartSearch'], { ...openGate, llm: undefined })).toEqual([])
  })

  it('drops API sources whose credentials are missing and restores them when filled', () => {
    const selected = [...PLATFORMS]
    const missing: GateSettings = { ...openGate, discogsToken: '', ebayClientSecret: undefined }

    expect(filterAllowedPlatforms(selected, missing)).toEqual(['smartSearch', 'xianyu', 'taobao'])
    expect(filterAllowedPlatforms(['discogs', 'ebay'], missing)).toEqual([])
    expect(filterAllowedPlatforms(selected, openGate)).toEqual([...PLATFORMS])
    // A read-only projection: the persisted selection is never mutated.
    expect(selected).toEqual([...PLATFORMS])
  })
})

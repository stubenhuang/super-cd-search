import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  getSettings,
  getSetting,
  setSetting,
  deleteSetting,
  updateSettings,
  getLanToken,
  setLanToken,
  PUBLIC_SETTING_KEYS
} from '../src/main/settings'
import { DEFAULT_SEARCH_PLATFORMS, DEFAULT_BARCODE_PROVIDERS } from '../src/shared/platforms'
import { DEFAULT_APIFY_SETTINGS } from '../src/shared/apify'
import { DEFAULT_FEISHU_SETTINGS } from '../src/shared/feishu'
import { DEFAULT_SMART_SEARCH_SETTINGS } from '../src/shared/smart-search'
import type { SmartSearchSite } from '../src/shared/types'

beforeEach(() => {
  // Derived from the real key list so a newly added setting cannot leak
  // between tests (and so this file never needs touching again).
  for (const key of PUBLIC_SETTING_KEYS) deleteSetting(key)
  setLanToken('')
})

describe('settings', () => {
  it('returns undefined for unset settings and defaults for search platforms', () => {
    expect(getSettings()).toEqual({
      discogsToken: undefined,
      ebayClientId: undefined,
      ebayClientSecret: undefined,
      proxyEnabled: undefined,
      proxyHost: undefined,
      proxyPort: undefined,
      llm: DEFAULT_SMART_SEARCH_SETTINGS,
      smartSearchCookies: {},
      apify: DEFAULT_APIFY_SETTINGS,
      feishu: DEFAULT_FEISHU_SETTINGS,
      searchPlatforms: DEFAULT_SEARCH_PLATFORMS,
      displayCurrency: 'USD',
      lanEnabled: undefined,
      lanHost: undefined,
      lanPort: undefined,
      barcodeProviders: DEFAULT_BARCODE_PROVIDERS,
      lastExportDirectory: undefined,
      autoUpdateEnabled: true,
      listingAccounts: []
    })
    expect(getSetting('discogsToken')).toBeUndefined()
    expect(PUBLIC_SETTING_KEYS.has('autoSmartGenerate' as never)).toBe(false)
  })

  it('round-trips the selected search platforms', () => {
    setSetting('searchPlatforms', ['discogs', 'tower' as never])

    expect(getSetting('searchPlatforms')).toEqual(['discogs', 'tower'])
    // getSettings() drops platform ids no longer in PLATFORMS.
    expect(getSettings().searchPlatforms).toEqual(['discogs'])
  })

  it('round-trips scalar settings', () => {
    setSetting('discogsToken', 'token-123')
    setSetting('proxyEnabled', true)
    setSetting('proxyHost', '127.0.0.1')
    setSetting('proxyPort', 8080)

    expect(getSetting('discogsToken')).toBe('token-123')
    expect(getSetting('proxyEnabled')).toBe(true)
    expect(getSetting('proxyHost')).toBe('127.0.0.1')
    expect(getSetting('proxyPort')).toBe(8080)
    expect(getSettings().discogsToken).toBe('token-123')
  })

  it('normalizes encrypted smart-search cookies on read and write', () => {
    setSetting('smartSearchCookies', {
      'www.suruga-ya.jp': { cf_clearance: 'clearance-value' },
      'unknown.example': { token: 'nope' }
    })
    const expected = { 'www.suruga-ya.jp': { cf_clearance: 'clearance-value' } }
    expect(getSetting('smartSearchCookies')).toEqual(expected)
    expect(getSettings().smartSearchCookies).toEqual(expected)
    updateSettings({ smartSearchCookies: { 'jp.mercari.com': { country_code: 'JP', foo: 'bar' } } })
    expect(getSetting('smartSearchCookies')).toEqual({ 'jp.mercari.com': { foo: 'bar' } })
    expect(PUBLIC_SETTING_KEYS.has('smartSearchCookies')).toBe(true)
  })

  it('round-trips LAN settings without exposing the access token in getSettings', () => {
    setSetting('lanEnabled', true)
    setSetting('lanHost', '192.168.1.5')
    setSetting('lanPort', 9000)
    setLanToken('secret-token')

    expect(getSetting('lanEnabled')).toBe(true)
    expect(getSetting('lanHost')).toBe('192.168.1.5')
    expect(getSetting('lanPort')).toBe(9000)
    expect(getSettings()).toMatchObject({ lanEnabled: true, lanHost: '192.168.1.5', lanPort: 9000 })
    expect('lanToken' in getSettings()).toBe(false)
    expect(getLanToken()).toBe('secret-token')
  })

  it('round-trips the last export directory', () => {
    setSetting('lastExportDirectory', '/Users/me/Exports')
    expect(getSetting('lastExportDirectory')).toBe('/Users/me/Exports')
    expect(getSettings().lastExportDirectory).toBe('/Users/me/Exports')
  })

  it('round-trips the barcode provider order', () => {
    setSetting('barcodeProviders', ['tower', 'discogs', 'yahoo'] as never)

    expect(getSetting('barcodeProviders')).toEqual(['tower', 'discogs', 'yahoo'])
    expect(getSettings().barcodeProviders).toEqual(['discogs'])
  })

  it('self-heals to the default provider when every stored provider was removed', () => {
    setSetting('barcodeProviders', ['tower', 'hmv'] as never)
    expect(getSettings().barcodeProviders).toEqual(DEFAULT_BARCODE_PROVIDERS)
  })

  it('round-trips smart-search settings and normalizes the site list', () => {
    const smart = {
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm',
      sites: ['cdjapan', 'kojima', 'kojima', 'retired'] as unknown as SmartSearchSite[]
    }

    setSetting('llm', smart)

    expect(getSetting('llm')).toEqual({
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm',
      sites: ['kojima', 'cdjapan']
    })
    expect(getSettings().llm?.sites).toEqual(['kojima', 'cdjapan'])
  })

  it('normalizes the legacy llm shape on read', () => {
    // Older settings files are never rewritten; getSetting/getSettings project
    // the `enabled`/`platformEnabled` fields into today's `sites` list.
    const legacy = {
      enabled: true,
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm',
      platformEnabled: {
        discogs: true,
        ebay: false,
        kojima: false,
        cdjapan: true
      }
    }

    setSetting('llm', legacy as never)

    expect(getSetting('llm')).toEqual({
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm',
      sites: ['cdjapan']
    })
    expect(getSettings().llm).toEqual(getSetting('llm'))
  })

  it('round-trips Apify settings and merges defaults for partial values', () => {
    setSetting('apify', { ...DEFAULT_APIFY_SETTINGS, token: 'apify-token', num: 20 })
    expect(getSetting('apify')?.token).toBe('apify-token')
    expect(getSetting('apify')?.num).toBe(20)

    setSetting('apify', { token: 'only-token' } as typeof DEFAULT_APIFY_SETTINGS)
    expect(getSettings().apify).toEqual({ ...DEFAULT_APIFY_SETTINGS, token: 'only-token' })
  })

  it('round-trips Feishu settings, merges defaults and keeps syncing off by default', () => {
    expect(DEFAULT_FEISHU_SETTINGS.enabled).toBe(false)
    expect(PUBLIC_SETTING_KEYS.has('feishu')).toBe(true)

    setSetting('feishu', { ...DEFAULT_FEISHU_SETTINGS, enabled: true, appId: 'cli', appSecret: 'sec', appToken: 'app', tableId: 'tbl' })
    expect(getSettings().feishu).toEqual({
      ...DEFAULT_FEISHU_SETTINGS, enabled: true, appId: 'cli', appSecret: 'sec', appToken: 'app', tableId: 'tbl'
    })

    setSetting('feishu', { appId: 'only-id' } as typeof DEFAULT_FEISHU_SETTINGS)
    expect(getSettings().feishu).toEqual({ ...DEFAULT_FEISHU_SETTINGS, appId: 'only-id' })
  })

  it('deletes settings', () => {
    setSetting('discogsToken', 'token-123')
    deleteSetting('discogsToken')
    expect(getSetting('discogsToken')).toBeUndefined()
    expect(getSettings().discogsToken).toBeUndefined()
  })

  it('allows setting and clearing empty strings', () => {
    setSetting('discogsToken', '')
    expect(getSetting('discogsToken')).toBe('')
  })

  it('uses SETTINGS_ENCRYPTION_KEY from the environment without crashing', () => {
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', 'b'.repeat(32))
    expect(() => setSetting('ebayClientId', 'x')).not.toThrow()
    expect(getSetting('ebayClientId')).toBe('x')
    vi.unstubAllEnvs()
  })
})

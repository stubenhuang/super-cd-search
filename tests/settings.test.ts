import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  getSettings,
  getSetting,
  setSetting,
  deleteSetting,
  getLanToken,
  setLanToken,
  PUBLIC_SETTING_KEYS
} from '../src/main/settings'
import { DEFAULT_SEARCH_PLATFORMS, DEFAULT_BARCODE_PROVIDERS } from '../src/shared/platforms'
import { DEFAULT_APIFY_SETTINGS } from '../src/shared/apify'
import { DEFAULT_WSA_SETTINGS } from '../src/shared/wsa'
import { DEFAULT_FEISHU_SETTINGS } from '../src/shared/feishu'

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
      llm: undefined,
      apify: DEFAULT_APIFY_SETTINGS,
      wsa: DEFAULT_WSA_SETTINGS,
      feishu: DEFAULT_FEISHU_SETTINGS,
      searchPlatforms: DEFAULT_SEARCH_PLATFORMS,
      autoSmartGenerate: false,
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
  })

  it('round-trips the selected search platforms and auto-generate switch', () => {
    setSetting('searchPlatforms', ['discogs', 'tower'])
    setSetting('autoSmartGenerate', true)

    expect(getSetting('searchPlatforms')).toEqual(['discogs', 'tower'])
    expect(getSetting('autoSmartGenerate')).toBe(true)
    expect(getSettings().searchPlatforms).toEqual(['discogs', 'tower'])
    expect(getSettings().autoSmartGenerate).toBe(true)
  })

  it('normalizes the WSA site list without overwriting an explicitly cleared one', () => {
    expect(getSettings().wsa).toEqual(DEFAULT_WSA_SETTINGS)
    setSetting('wsa', { ...DEFAULT_WSA_SETTINGS, apiKey: 'sk-test', sites: '' })
    expect(getSettings().wsa).toEqual({ apiKey: 'sk-test', sites: '' })
    expect(getSetting('wsa')?.sites).toBe('')

    setSetting('wsa', { apiKey: 'sk-test' } as typeof DEFAULT_WSA_SETTINGS)
    expect(getSettings().wsa).toEqual({ ...DEFAULT_WSA_SETTINGS, apiKey: 'sk-test' })
    expect(PUBLIC_SETTING_KEYS.has('wsa')).toBe(true)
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
    setSetting('barcodeProviders', ['tower', 'discogs', 'yahoo'])

    expect(getSetting('barcodeProviders')).toEqual(['tower', 'discogs', 'yahoo'])
    expect(getSettings().barcodeProviders).toEqual(['tower', 'discogs', 'yahoo'])
  })

  it('round-trips nested object settings', () => {
    const llm = {
      enabled: true,
      apiBaseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm',
      platformEnabled: {
        discogs: true,
        ebay: false,
        kojima: true,
        hmv: true,
        yahoo: true,
        cdjapan: true,
        tower: true
      }
    }

    setSetting('llm', llm)

    expect(getSetting('llm')).toEqual(llm)
    expect(getSettings().llm?.platformEnabled.ebay).toBe(false)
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

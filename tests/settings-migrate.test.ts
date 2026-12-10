import { describe, it, expect } from 'vitest'
import { migrateImportedSettings } from '../src/main/settings/migrate'
import { PUBLIC_SETTING_KEYS } from '../src/main/settings'
import { PLATFORMS } from '../src/shared/platforms'

describe('migrateImportedSettings', () => {
  it('folds both legacy Japanese sites into one smartSearch entry, in canonical order', () => {
    expect(migrateImportedSettings({ searchPlatforms: ['cdjapan', 'discogs', 'kojima', 'ebay'] }))
      .toEqual({ searchPlatforms: ['discogs', 'ebay', 'smartSearch'] })
    expect(migrateImportedSettings({ searchPlatforms: ['kojima', 'cdjapan'] }))
      .toEqual({ searchPlatforms: ['smartSearch'] })
  })

  it('de-duplicates and drops unknown ids', () => {
    const input = { searchPlatforms: ['tower', 'smartSearch', 'kojima', 'smartSearch', 'cdjapan', 'hmv', 42] }
    expect(migrateImportedSettings(input)).toEqual({ searchPlatforms: ['smartSearch'] })
    expect(migrateImportedSettings({ searchPlatforms: [...PLATFORMS, ...PLATFORMS] }))
      .toEqual({ searchPlatforms: [...PLATFORMS] })
  })

  it('is idempotent', () => {
    const once = migrateImportedSettings({
      searchPlatforms: ['cdjapan', 'kojima', 'kojima', 'discogs', 'retired']
    })
    expect(migrateImportedSettings(once)).toEqual(once)
  })

  it('keeps every other key untouched, including legacy llm and retired switches', () => {
    const legacy = {
      searchPlatforms: ['kojima', 'discogs'],
      llm: { enabled: true, apiBaseUrl: 'https://api.example.com/v1', apiKey: 'secret', model: 'm' },
      discogsToken: 'token',
      autoSmartGenerate: true
    }
    const migrated = migrateImportedSettings(legacy)

    expect(migrated).toEqual({ ...legacy, searchPlatforms: ['discogs', 'smartSearch'] })
    expect(migrated.llm).toBe(legacy.llm)
    // The retired switch is not rewritten by migrate.ts. It cannot reach the
    // store: importSettingsBackup filters through PUBLIC_SETTING_KEYS.
    expect(migrated.autoSmartGenerate).toBe(true)
    expect(PUBLIC_SETTING_KEYS.has('autoSmartGenerate' as never)).toBe(false)
    expect(PUBLIC_SETTING_KEYS.has('lanToken' as never)).toBe(false)
    expect(PUBLIC_SETTING_KEYS.has('llm')).toBe(true)
  })

  it('leaves a non-array or missing platform selection alone', () => {
    expect(migrateImportedSettings({})).toEqual({})
    expect(migrateImportedSettings({ searchPlatforms: 'kojima' })).toEqual({ searchPlatforms: 'kojima' })
    expect(migrateImportedSettings({ searchPlatforms: [] })).toEqual({ searchPlatforms: [] })
  })

  it('drops retired Lens Apify fields but keeps the current Xianyu config', () => {
    const legacy = {
      apify: {
        token: 'xianyu-token',
        xianyuActor: 'me~my-actor',
        maxItems: 5,
        timeoutMs: 60_000,
        lensActor: 'johnvc~google-lens-api',
        num: 400
      },
      discogsToken: 'token'
    }
    const snapshot = JSON.parse(JSON.stringify(legacy)) as typeof legacy
    const migrated = migrateImportedSettings(legacy)

    expect(migrated).toEqual({
      ...legacy,
      apify: { token: 'xianyu-token', xianyuActor: 'me~my-actor', maxItems: 5, timeoutMs: 60_000 }
    })
    expect(migrated.apify).not.toHaveProperty('lensActor')
    expect(migrated.apify).not.toHaveProperty('num')
    // Pure: a fresh apify object, no mutation of the decoded backup, idempotent.
    expect(migrated.apify).not.toBe(legacy.apify)
    expect(legacy).toEqual(snapshot)
    expect(migrateImportedSettings(migrated)).toEqual(migrated)
  })

  it('never invents an apify key or rewrites a non-object apify value', () => {
    expect(migrateImportedSettings({})).not.toHaveProperty('apify')
    expect(migrateImportedSettings({ apify: null })).toEqual({ apify: null })
    const withArray = { apify: ['legacy'], searchPlatforms: ['kojima'] }
    const migrated = migrateImportedSettings(withArray)
    expect(migrated.apify).toBe(withArray.apify)
    expect(migrated.searchPlatforms).toEqual(['smartSearch'])
    expect(migrateImportedSettings(migrated)).toEqual(migrated)
  })

  it('is pure: returns a fresh object and never mutates the decoded backup', () => {
    const decoded = { searchPlatforms: ['kojima', 'cdjapan'], discogsToken: 'token' }
    const snapshot = { ...decoded, searchPlatforms: [...decoded.searchPlatforms] }
    const migrated = migrateImportedSettings(decoded)

    expect(migrated).not.toBe(decoded)
    expect(migrated.searchPlatforms).not.toBe(decoded.searchPlatforms)
    expect(decoded).toEqual(snapshot)
  })
})

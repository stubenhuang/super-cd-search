import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  resolveBarcodeCatalog,
  resolveBarcodeCatalogCached,
  getConfiguredBarcodeProviders,
  getCachedBarcodeResolution,
  cacheBarcodeResolution,
  clearBarcodeResolutionCache,
  type BarcodeProviderResolver,
  type BarcodeProviderOutcome
} from '../src/main/barcode/resolver'
import { deleteSetting, setSetting } from '../src/main/settings'
import type { BarcodeProvider } from '../src/shared/types'

function resolversFor(outcome: BarcodeProviderOutcome): Record<BarcodeProvider, BarcodeProviderResolver> {
  return { discogs: async () => outcome }
}

beforeEach(() => {
  clearBarcodeResolutionCache()
  deleteSetting('barcodeProviders')
})

describe('resolveBarcodeCatalog', () => {
  it('returns a high-confidence Discogs hit', async () => {
    const result = await resolveBarcodeCatalog('1234567890123', ['discogs'], resolversFor({
      status: 'found',
      candidate: { catalogNumber: 'X-1', title: 'Album', source: 'discogs', confidence: 'high' }
    }))
    expect(result).toMatchObject({ status: 'found', attemptedSources: ['discogs'] })
  })

  it('returns no_token when Discogs has no token', async () => {
    const result = await resolveBarcodeCatalog('1234567890123', ['discogs'], resolversFor({ status: 'no_token' }))
    expect(result).toMatchObject({ status: 'no_token', attemptedSources: ['discogs'] })
  })

  it('drops retired provider ids from a stale setting', () => {
    // Simulates a settings file written by an older version.
    setSetting('barcodeProviders', ['tower', 'discogs', 'yahoo'] as unknown as BarcodeProvider[])
    expect(getConfiguredBarcodeProviders()).toEqual(['discogs'])
  })

  it('falls back to the default order only when the setting is missing', () => {
    setSetting('barcodeProviders', [])
    expect(getConfiguredBarcodeProviders()).toEqual([])
    deleteSetting('barcodeProviders')
    expect(getConfiguredBarcodeProviders()).toEqual(['discogs'])
  })

  it('returns an error when every provider is disabled', async () => {
    const result = await resolveBarcodeCatalog('1234567890123', [], resolversFor({ status: 'not_found' }))
    expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('没有启用') })
  })

  it('caches found, candidates and not_found resolutions but not errors or no_token', async () => {
    const found = {
      status: 'found' as const,
      candidate: { catalogNumber: 'X-1', title: 'Album', source: 'discogs' as const, confidence: 'high' as const },
      attemptedSources: ['discogs' as const]
    }
    cacheBarcodeResolution('1111111111111', found)
    expect(getCachedBarcodeResolution('1111111111111')).toEqual(found)

    cacheBarcodeResolution('2222222222222', { status: 'error', message: 'boom' })
    expect(getCachedBarcodeResolution('2222222222222')).toBeNull()

    cacheBarcodeResolution('3333333333333', { status: 'no_token', attemptedSources: ['discogs'] })
    expect(getCachedBarcodeResolution('3333333333333')).toBeNull()

    clearBarcodeResolutionCache()
    expect(getCachedBarcodeResolution('1111111111111')).toBeNull()
  })

  it('resolveBarcodeCatalogCached reuses a cached resolution without calling providers', async () => {
    const spy = vi.fn(async () => ({ status: 'not_found' as const }))
    const resolution = {
      status: 'candidates' as const,
      candidates: [{ catalogNumber: 'X-1', title: 'Album', source: 'discogs' as const, confidence: 'low' as const }],
      attemptedSources: ['discogs' as const]
    }
    cacheBarcodeResolution('4444444444444', resolution, ['discogs'])

    expect(await resolveBarcodeCatalogCached('4444444444444', ['discogs'], { discogs: spy })).toEqual(resolution)
    expect(spy).not.toHaveBeenCalled()
  })
})

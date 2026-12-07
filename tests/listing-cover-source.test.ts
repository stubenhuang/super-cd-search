import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockReadListingDetail } = vi.hoisted(() => ({
  mockReadListingDetail: vi.fn()
}))

// ipc/listing.ts already reads details through this module; only the network
// layer is stubbed so resolveCoverSource's normalization stays a pure unit.
vi.mock('../src/main/feishu/archive-detail', () => ({
  readListingDetail: mockReadListingDetail
}))

import { resolveCoverSource } from '../src/main/ipc/listing'
import type { ArchivedListing } from '../src/shared/listing'

const CATALOG = 'SICP-6480:1'
const NEW_URL = 'https://img.example/new.jpg'

function detailItem(overrides: Record<string, unknown> = {}): ArchivedListing {
  return {
    catalogNumber: CATALOG,
    name: null,
    artist: null,
    coverUrl: null,
    coverFileToken: 'tok_new',
    status: null,
    details: {} as ArchivedListing['details'],
    results: [],
    condition: null,
    stockLocation: null,
    createdAt: null,
    priceCNY: null,
    priceUSD: null,
    lastUpdated: null,
    listed: false,
    recordId: null,
    ...overrides
  } as ArchivedListing
}

function ok(item: ArchivedListing | null, extra: Record<string, unknown> = {}) {
  return { status: 'ok', item, ...extra }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockReadListingDetail.mockReset()
})

describe('resolveCoverSource', () => {
  it('returns the current row attachment token without forcing a network read', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem()))

    await expect(resolveCoverSource(CATALOG)).resolves.toEqual({
      attachmentToken: 'tok_new',
      coverUrl: null
    })
    expect(mockReadListingDetail).toHaveBeenCalledWith(CATALOG)
    expect(mockReadListingDetail).toHaveBeenCalledTimes(1)
  })

  it('returns a legacy URL for a row without an attachment', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem({
      coverFileToken: null,
      coverUrl: NEW_URL
    })))

    await expect(resolveCoverSource(CATALOG)).resolves.toEqual({
      attachmentToken: null,
      coverUrl: NEW_URL
    })
  })

  it('drops invalid tokens and non-http URLs', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem({
      coverFileToken: '../evil',
      coverUrl: 'javascript:alert(1)'
    })))

    await expect(resolveCoverSource(CATALOG)).resolves.toBeUndefined()
  })

  it('trims and caps a long URL while keeping the token', async () => {
    const longUrl = `${NEW_URL}?${'x'.repeat(3000)}`
    mockReadListingDetail.mockResolvedValue(ok(detailItem({ coverUrl: `  ${longUrl}  ` })))

    const source = await resolveCoverSource(CATALOG)
    expect(source?.attachmentToken).toBe('tok_new')
    expect(source?.coverUrl).toBe(longUrl.slice(0, 2048))
  })

  it('treats a row with neither field as ambiguous (stale field-set snapshot)', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem({ coverFileToken: null })))

    await expect(resolveCoverSource(CATALOG)).resolves.toBeUndefined()
  })

  it('joins the forced read once when the detail cache served a stale item', async () => {
    mockReadListingDetail
      .mockResolvedValueOnce(ok(detailItem({ coverFileToken: 'tok_old' }), { stale: true }))
      .mockResolvedValueOnce(ok(detailItem()))

    await expect(resolveCoverSource(CATALOG)).resolves.toEqual({
      attachmentToken: 'tok_new',
      coverUrl: null
    })
    expect(mockReadListingDetail).toHaveBeenNthCalledWith(2, CATALOG, { force: true })
    expect(mockReadListingDetail).toHaveBeenCalledTimes(2)
  })

  it('gives up when the forced read is still stale', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem(), { stale: true }))

    await expect(resolveCoverSource(CATALOG)).resolves.toBeUndefined()
  })

  it.each([
    ['unconfigured', { status: 'unconfigured', item: null }],
    ['error', { status: 'error', item: null }],
    ['not-found', { status: 'not-found', item: null }],
    ['ok without item', ok(null)],
    ['malformed result', { item: detailItem() }],
    ['non-Promise result', undefined]
  ])('degrades to undefined on %s', async (_label, result) => {
    mockReadListingDetail.mockResolvedValue(result)

    await expect(resolveCoverSource(CATALOG)).resolves.toBeUndefined()
  })

  it('ignores a detail row whose catalog number does not match', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem({ catalogNumber: 'OTHER-1' })))

    await expect(resolveCoverSource(CATALOG)).resolves.toBeUndefined()
  })

  it('never throws when the detail read rejects', async () => {
    mockReadListingDetail.mockRejectedValue(new Error('Feishu offline'))

    await expect(resolveCoverSource(CATALOG)).resolves.toBeUndefined()
  })

  it('skips the lookup for an empty catalog and caps an overlong one', async () => {
    mockReadListingDetail.mockResolvedValue(ok(detailItem()))

    await expect(resolveCoverSource('')).resolves.toBeUndefined()
    expect(mockReadListingDetail).not.toHaveBeenCalled()
    await expect(resolveCoverSource('x'.repeat(300))).resolves.toBeUndefined()
    expect(mockReadListingDetail).toHaveBeenCalledWith('x'.repeat(200))
  })
})

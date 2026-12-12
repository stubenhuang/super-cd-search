import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { FeishuSettings } from '../src/shared/types'

const {
  mockFindRecord, mockReadSettings, mockGetFieldSet, mockTrust, mockAddListener, getListener
} = vi.hoisted(() => {
  let listener: (() => void) | null = null
  return {
    mockFindRecord: vi.fn(),
    mockReadSettings: vi.fn(),
    mockGetFieldSet: vi.fn(),
    mockTrust: vi.fn(),
    mockAddListener: vi.fn((fn: () => void) => { listener = fn }),
    getListener: () => listener
  }
})

vi.mock('../src/main/feishu/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/feishu/client')>(),
  findRecordByCatalogNumber: mockFindRecord,
  readFeishuSettings: mockReadSettings
}))
vi.mock('../src/main/feishu/field-set', () => ({
  getArchiveFieldSet: mockGetFieldSet,
  intersectFields: (names: readonly string[]) => [...names]
}))
vi.mock('../src/main/feishu/archive-cache', () => ({
  getArchiveCacheTrust: mockTrust,
  addArchiveInvalidationListener: mockAddListener
}))

import {
  getListingDetailCacheState,
  readListingDetail,
  resetListingDetailCache
} from '../src/main/feishu/archive-detail'

const CONFIG: FeishuSettings = {
  enabled: true, appId: 'cli_a1', appSecret: 'secret', appToken: 'appTOKEN', tableId: 'tblXYZ'
}
const TRUST = { generation: 1, configKey: 'KEY1', dirty: false }

function row(catalog = 'A-1') {
  return { record_id: `rec-${catalog}`, fields: { 编号: catalog, name: 'Name' }, createdTime: 1000 }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetListingDetailCache()
  mockReadSettings.mockReturnValue(CONFIG)
  mockGetFieldSet.mockResolvedValue({ names: new Set(['编号', 'resultsJson']), key: 'KEY1' })
  mockTrust.mockReturnValue(TRUST)
  mockFindRecord.mockResolvedValue(row())
})

describe('readListingDetail', () => {
  it('validates the IPC payload before any request', async () => {
    expect((await readListingDetail('')).status).toBe('error')
    expect(mockFindRecord).not.toHaveBeenCalled()
  })

  it('parses the full row and serves later reads from the LRU', async () => {
    const first = await readListingDetail('A-1')
    expect(first.status).toBe('ok')
    expect(first.item).toMatchObject({ catalogNumber: 'A-1', name: 'Name', createdAt: 1000 })
    expect(first.item?.details).toBeDefined()
    expect(first.item?.results).toEqual([])
    expect(mockFindRecord).toHaveBeenCalledWith(
      expect.anything(), 'A-1', expect.objectContaining({
        fieldNames: expect.arrayContaining(['数量']), automaticFields: true
      })
    )
    expect(mockFindRecord).toHaveBeenCalledTimes(1)
    expect((await readListingDetail('A-1')).status).toBe('ok')
    expect(mockFindRecord).toHaveBeenCalledTimes(1)
    expect(getListingDetailCacheState()).toEqual({ size: 1, inflight: 0 })
  })

  it('deduplicates concurrent requests for the same catalog', async () => {
    let resolve!: (value: unknown) => void
    mockFindRecord.mockReturnValue(new Promise(r => { resolve = r }))
    const a = readListingDetail('A-1')
    const b = readListingDetail('A-1')
    await Promise.resolve()
    expect(mockFindRecord).toHaveBeenCalledTimes(1)
    resolve(row())
    expect(await a).toEqual(await b)
  })

  it('reports not-found and mismatched catalogs without caching', async () => {
    mockFindRecord.mockResolvedValueOnce(null)
    expect((await readListingDetail('A-1')).status).toBe('not-found')
    mockFindRecord.mockResolvedValueOnce(row('B-2'))
    expect((await readListingDetail('A-1')).status).toBe('error')
    expect(getListingDetailCacheState().size).toBe(0)
  })

  it('does not install a result whose generation changed mid-request', async () => {
    mockFindRecord.mockImplementation(async () => {
      mockTrust.mockReturnValue({ ...TRUST, generation: 2 })
      return row()
    })
    expect((await readListingDetail('A-1')).status).toBe('ok')
    expect(getListingDetailCacheState().size).toBe(0)
  })

  it('serves a stale row while refreshing in the background', async () => {
    await readListingDetail('A-1')
    const now = Date.now()
    const realNow = Date.now
    Date.now = () => now + 6 * 60 * 1000
    try {
      const stale = await readListingDetail('A-1')
      expect(stale.stale).toBe(true)
      expect(stale.item?.catalogNumber).toBe('A-1')
      await vi.waitFor(() => expect(mockFindRecord).toHaveBeenCalledTimes(2))
    } finally {
      Date.now = realNow
    }
  })

  it('clears the cache through the invalidation listener', async () => {
    await readListingDetail('A-1')
    const listener = getListener()
    expect(listener).toBeTypeOf('function')
    listener?.()
    expect(getListingDetailCacheState().size).toBe(0)
    await readListingDetail('A-1')
    expect(mockFindRecord).toHaveBeenCalledTimes(2)
  })
})

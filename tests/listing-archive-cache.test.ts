import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ArchivedListing, ListingArchiveResult } from '../src/shared/listing'

const { mockLoad, mockReadSettings, mockBroadcast, mockFieldSetKey } = vi.hoisted(() => ({
  mockLoad: vi.fn(),
  mockReadSettings: vi.fn(),
  mockBroadcast: vi.fn(),
  mockFieldSetKey: vi.fn()
}))

vi.mock('../src/main/feishu/archive-list', () => ({ loadListingArchive: mockLoad }))
vi.mock('../src/main/feishu/field-set', () => ({
  archiveFieldSetKey: mockFieldSetKey,
  resetArchiveFieldSet: vi.fn()
}))
vi.mock('../src/main/feishu/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/feishu/client')>()
  return { ...actual, readFeishuSettings: mockReadSettings }
})
vi.mock('../src/main/window-broadcast', () => ({ broadcastToWindows: mockBroadcast }))

import {
  beginArchiveWrite,
  finishArchiveWrite,
  getListingArchiveCacheState,
  invalidateListingArchive,
  readListingArchive,
  resetListingArchiveCache
} from '../src/main/feishu/archive-cache'
import { LISTING_ARCHIVE_INVALIDATED_CHANNEL } from '../src/shared/listing'

const CONFIG = {
  enabled: true,
  appId: 'cli_a1',
  appSecret: 'secret',
  appToken: 'appTOKEN',
  tableId: 'tblXYZ'
}

function items(catalog: string): ArchivedListing[] {
  return [{ catalogNumber: catalog }] as unknown as ArchivedListing[]
}

function ok(catalog: string): ListingArchiveResult {
  return { status: 'ok', items: items(catalog) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function frames(reason?: string) {
  return mockBroadcast.mock.calls
    .filter(call => call[0] === LISTING_ARCHIVE_INVALIDATED_CHANNEL)
    .map(call => call[1] as { reason: string; generation: number; fetchedAt?: number | null; message?: string })
    .filter(frame => reason === undefined || frame.reason === reason)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
  mockReadSettings.mockReturnValue({ ...CONFIG })
  mockFieldSetKey.mockReturnValue('KEY1')
  resetListingArchiveCache()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('readListingArchive cache', () => {
  it('serves a fresh cache with zero network work', async () => {
    mockLoad.mockResolvedValue(ok('A'))
    const first = await readListingArchive()
    expect(first.status).toBe('ok')
    expect(first.stale).toBe(false)
    const second = await readListingArchive()
    const third = await readListingArchive()
    expect(mockLoad).toHaveBeenCalledTimes(1)
    expect(second.fetchedAt).toBe(first.fetchedAt)
    expect(third.items[0].catalogNumber).toBe('A')
    expect(frames('updated')).toHaveLength(1)
    expect(getListingArchiveCacheState().hasEntry).toBe(true)
  })

  it('returns stale rows immediately, then broadcasts the SWR result', async () => {
    mockLoad.mockResolvedValueOnce(ok('A'))
    await readListingArchive()
    const refresh = deferred<ListingArchiveResult>()
    mockLoad.mockReturnValueOnce(refresh.promise)
    vi.setSystemTime(new Date('2026-12-05T10:06:00Z'))

    const stale = await readListingArchive()
    expect(stale.stale).toBe(true)
    expect(stale.items[0].catalogNumber).toBe('A')
    expect(mockLoad).toHaveBeenCalledTimes(2)
    refresh.resolve(ok('B'))
    await vi.waitFor(() => expect(frames('updated')).toHaveLength(2))
    expect(frames('updated')[1].fetchedAt).toBeGreaterThan(frames('updated')[0].fetchedAt ?? 0)

    const fresh = await readListingArchive()
    expect(fresh.stale).toBe(false)
    expect(fresh.items[0].catalogNumber).toBe('B')
    expect(mockLoad).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent ordinary reads', async () => {
    const pending = deferred<ListingArchiveResult>()
    mockLoad.mockReturnValue(pending.promise)
    const a = readListingArchive()
    const b = readListingArchive()
    expect(mockLoad).toHaveBeenCalledTimes(1)
    pending.resolve(ok('A'))
    expect((await a).items).toEqual((await b).items)
  })

  it('does not let force join an ordinary or SWR fetch', async () => {
    const ordinary = deferred<ListingArchiveResult>()
    mockLoad.mockReturnValueOnce(ordinary.promise)
    const slow = readListingArchive()
    const forced = deferred<ListingArchiveResult>()
    mockLoad.mockReturnValueOnce(forced.promise)
    const fast = readListingArchive({ force: true })
    expect(mockLoad).toHaveBeenCalledTimes(2)
    forced.resolve(ok('FORCED'))
    expect((await fast).items[0].catalogNumber).toBe('FORCED')
    ordinary.resolve(ok('ORDINARY'))
    await slow
    // The ordinary result started before the force, so it is never installed.
    expect((await readListingArchive()).items[0].catalogNumber).toBe('FORCED')
  })

  it('joins concurrent force requests but penetrates a fresh cache', async () => {
    mockLoad.mockResolvedValueOnce(ok('A'))
    await readListingArchive()
    const pending = deferred<ListingArchiveResult>()
    mockLoad.mockReturnValueOnce(pending.promise)
    const a = readListingArchive({ force: true })
    const b = readListingArchive({ force: true })
    expect(mockLoad).toHaveBeenCalledTimes(2)
    pending.resolve(ok('B'))
    expect((await a).items[0].catalogNumber).toBe('B')
    expect((await b).items[0].catalogNumber).toBe('B')
    expect(frames('updated')).toHaveLength(2)
  })

  it('invalidates on config fingerprint change', async () => {
    mockLoad.mockResolvedValue(ok('A'))
    await readListingArchive()
    mockReadSettings.mockReturnValue({ ...CONFIG, tableId: 'tblOTHER' })
    const next = await readListingArchive()
    expect(next.items[0].catalogNumber).toBe('A')
    expect(mockLoad).toHaveBeenCalledTimes(2)
    expect(frames('settings')).toHaveLength(1)
  })

  it('marks reads untrusted during a write and never installs them', async () => {
    beginArchiveWrite()
    mockLoad.mockResolvedValueOnce(ok('HALF'))
    const result = await readListingArchive()
    expect(result.untrusted).toBe(true)
    expect(getListingArchiveCacheState().hasEntry).toBe(false)
    finishArchiveWrite()
    mockLoad.mockResolvedValueOnce(ok('CLEAN'))
    expect((await readListingArchive()).untrusted).toBeUndefined()
    expect(getListingArchiveCacheState().hasEntry).toBe(true)
  })

  it('defers an in-queue invalidation to one broadcast', async () => {
    mockLoad.mockResolvedValue(ok('A'))
    await readListingArchive()
    vi.clearAllMocks()
    beginArchiveWrite()
    invalidateListingArchive('write')
    expect(frames()).toHaveLength(0)
    finishArchiveWrite()
    expect(frames('write')).toHaveLength(1)
    expect(getListingArchiveCacheState().hasEntry).toBe(false)
  })

  it('drops an in-flight result whose generation was invalidated', async () => {
    beginArchiveWrite()
    const pending = deferred<ListingArchiveResult>()
    mockLoad.mockReturnValueOnce(pending.promise)
    const read = readListingArchive()
    finishArchiveWrite()
    invalidateListingArchive('write')
    pending.resolve(ok('OLD'))
    expect((await read).untrusted).toBe(true)
    expect(getListingArchiveCacheState().hasEntry).toBe(false)
  })

  it('keeps the old entry and broadcasts swr-failed with a cooldown', async () => {
    mockLoad.mockResolvedValueOnce(ok('A'))
    await readListingArchive()
    mockLoad.mockResolvedValue({ status: 'error', items: [], message: 'offline' })
    vi.setSystemTime(new Date('2026-12-05T10:06:00Z'))
    expect((await readListingArchive()).items[0].catalogNumber).toBe('A')
    await vi.waitFor(() => expect(frames('swr-failed')).toHaveLength(1))
    expect(frames('swr-failed')[0].message).toBe('offline')
    const calls = mockLoad.mock.calls.length
    await readListingArchive()
    await readListingArchive()
    expect(mockLoad).toHaveBeenCalledTimes(calls)
    expect(getListingArchiveCacheState().hasEntry).toBe(true)
  })

  it('never caches unconfigured or error results', async () => {
    mockLoad.mockResolvedValueOnce({ status: 'unconfigured', items: [] })
    expect((await readListingArchive()).status).toBe('unconfigured')
    mockLoad.mockResolvedValueOnce({ status: 'error', items: [], message: 'boom' })
    expect((await readListingArchive()).status).toBe('error')
    expect(getListingArchiveCacheState().hasEntry).toBe(false)
  })

  it('accepts a field-set snapshot populated during the first read', async () => {
    mockFieldSetKey.mockReturnValue('')
    mockLoad.mockImplementation(async () => {
      mockFieldSetKey.mockReturnValue('KEY1')
      return { status: 'ok', items: items('A'), fieldSetKey: 'KEY1' }
    })
    expect((await readListingArchive()).untrusted).toBeUndefined()
    expect((await readListingArchive()).untrusted).toBeUndefined()
    expect(mockLoad).toHaveBeenCalledTimes(1)
    expect(getListingArchiveCacheState().hasEntry).toBe(true)
  })

  it('invalidates with a fields frame when columns change mid-scan', async () => {
    mockLoad.mockResolvedValueOnce({ status: 'ok', items: items('A'), fieldSetKey: 'KEY1' })
    await readListingArchive()
    mockLoad.mockResolvedValueOnce({ status: 'ok', items: items('B'), fieldSetKey: 'KEY2' })
    const result = await readListingArchive({ force: true })
    expect(result.untrusted).toBe(true)
    expect(frames('fields')).toHaveLength(1)
    expect(getListingArchiveCacheState().hasEntry).toBe(false)
  })
})

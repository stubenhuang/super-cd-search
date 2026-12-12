import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { FeishuSettings } from '../src/shared/types'
import type { FeishuFieldValue } from '../src/shared/feishu'

const { mockEnsureFields, mockFindRecordIds, mockBatchUpdate, mockReadSettings, mockBroadcast } = vi.hoisted(() => ({
  mockEnsureFields: vi.fn(),
  mockFindRecordIds: vi.fn(),
  mockBatchUpdate: vi.fn(),
  mockReadSettings: vi.fn(),
  mockBroadcast: vi.fn()
}))

vi.mock('../src/main/window-broadcast', () => ({ broadcastToWindows: mockBroadcast }))

vi.mock('../src/main/feishu/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/feishu/client')>()
  return {
    ...actual,
    ensureFields: mockEnsureFields,
    findRecordIds: mockFindRecordIds,
    batchUpdate: mockBatchUpdate,
    readFeishuSettings: mockReadSettings
  }
})

vi.mock('../src/main/feishu/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/feishu/sync')>()
  return {
    ...actual,
    enqueueFeishu: function <T>(task: () => Promise<T>): Promise<T> { return task() }
  }
})

import { setListingListed } from '../src/main/feishu/listed'
import { FEISHU_FIELD_TYPE_CHECKBOX, FEISHU_LISTED_FIELD } from '../src/shared/feishu'

const CONFIG: FeishuSettings = {
  enabled: true,
  appId: 'cli_a1',
  appSecret: 'secret',
  appToken: 'appTOKEN',
  tableId: 'tblXYZ'
}

interface Update {
  record_id: string
  fields: Record<string, FeishuFieldValue>
}

function written(): Update[] {
  return (mockBatchUpdate.mock.calls[0]?.[1] ?? []) as Update[]
}

beforeEach(() => {
  vi.resetAllMocks()
  mockReadSettings.mockReturnValue(CONFIG)
  mockEnsureFields.mockResolvedValue(new Map([[FEISHU_LISTED_FIELD, FEISHU_FIELD_TYPE_CHECKBOX]]))
  mockFindRecordIds.mockResolvedValue(new Map([['VRST-213', 'rec-search']]))
  mockBatchUpdate.mockResolvedValue(1)
})

describe('setListingListed', () => {
  it('refuses to write when Feishu is not configured', async () => {
    mockReadSettings.mockReturnValue({ ...CONFIG, enabled: false })
    const result = await setListingListed('VRST-213', true, 'rec-1')
    expect(result.ok).toBe(false)
    expect(mockBatchUpdate).not.toHaveBeenCalled()
  })

  it('creates the column as a checkbox and writes only that one column', async () => {
    const result = await setListingListed('VRST-213', true, 'rec-1')
    expect(result.ok).toBe(true)
    expect(mockEnsureFields).toHaveBeenCalledWith(
      expect.anything(),
      [FEISHU_LISTED_FIELD],
      { fieldTypes: { [FEISHU_LISTED_FIELD]: FEISHU_FIELD_TYPE_CHECKBOX }, onCreated: expect.any(Function) }
    )
    expect(mockFindRecordIds).not.toHaveBeenCalled()
    expect(written()).toEqual([{ record_id: 'rec-1', fields: { [FEISHU_LISTED_FIELD]: true } }])
    // A checkbox toggle must never refresh "last product-data update".
    expect(written()[0]?.fields).not.toHaveProperty('最后更新时间')
  })

  it('looks the record id up when the renderer did not supply one', async () => {
    await setListingListed('VRST-213', false)
    expect(written()).toEqual([{ record_id: 'rec-search', fields: { [FEISHU_LISTED_FIELD]: false } }])
  })

  it('writes a string into a manually created text column', async () => {
    mockEnsureFields.mockResolvedValue(new Map([[FEISHU_LISTED_FIELD, 1]]))
    const result = await setListingListed('VRST-213', true, 'rec-1')
    expect(result.ok).toBe(true)
    expect(written()[0]?.fields[FEISHU_LISTED_FIELD]).toBe('true')
  })

  it('reports a missing record instead of creating a new row', async () => {
    mockFindRecordIds.mockResolvedValue(new Map())
    const result = await setListingListed('VRST-213', true)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('未找到')
    expect(mockBatchUpdate).not.toHaveBeenCalled()
  })

  it('surfaces API failures so the renderer keeps its previous state', async () => {
    mockBatchUpdate.mockRejectedValue(new Error('network down'))
    const result = await setListingListed('VRST-213', true, 'rec-1')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('network down')
  })

  it('invalidates the archive cache exactly once after a confirmed write', async () => {
    expect((await setListingListed('VRST-213', true, 'rec-1')).ok).toBe(true)
    expect(mockBroadcast.mock.calls.filter(call => call[0] === 'listing:archive-invalidated')).toHaveLength(1)
    expect(mockBroadcast).toHaveBeenCalledWith(
      'listing:archive-invalidated', expect.objectContaining({ reason: 'write' })
    )
  })

  it('never invalidates on an unconfirmed write or a lookup miss', async () => {
    mockBatchUpdate.mockResolvedValue(0)
    expect((await setListingListed('VRST-213', true, 'rec-1')).ok).toBe(false)
    mockFindRecordIds.mockResolvedValue(new Map())
    expect((await setListingListed('VRST-213', true)).ok).toBe(false)
    expect(mockBroadcast.mock.calls.filter(call => call[0] === 'listing:archive-invalidated')).toHaveLength(0)
  })
})

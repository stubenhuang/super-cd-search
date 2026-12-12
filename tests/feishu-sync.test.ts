import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { FeishuSettings, QueryResult } from '../src/shared/types'
import {
  DEFAULT_FEISHU_SETTINGS,
  FEISHU_AUTO_FIELDS,
  FEISHU_FIELD_TYPE_CHECKBOX,
  FEISHU_LISTED_FIELD
} from '../src/shared/feishu'
import { deleteSetting, setSetting } from '../src/main/settings'
import { DETAIL_TEXT_STOCK_NOTE } from '../src/shared/details'

const {
  mockEnsureFields,
  mockFindRecordIds,
  mockFindArchivedResults,
  mockFindStoredListingFields,
  mockBatchCreate,
  mockBatchUpdate,
  mockTestConnection,
  mockDecideImageValue,
  mockApplyImageDecision
} = vi.hoisted(() => ({
  mockEnsureFields: vi.fn(),
  mockFindRecordIds: vi.fn(),
  mockFindArchivedResults: vi.fn(),
  mockFindStoredListingFields: vi.fn(),
  mockBatchCreate: vi.fn(),
  mockBatchUpdate: vi.fn(),
  mockTestConnection: vi.fn(),
  mockDecideImageValue: vi.fn(),
  mockApplyImageDecision: vi.fn()
}))

vi.mock('../src/main/feishu/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/feishu/client')>()
  return {
    ...actual,
    ensureFields: mockEnsureFields,
    findRecordIds: mockFindRecordIds,
    findArchivedResults: mockFindArchivedResults,
    findStoredListingFields: mockFindStoredListingFields,
    batchCreate: mockBatchCreate,
    batchUpdate: mockBatchUpdate,
    testFeishuConnection: mockTestConnection
  }
})

vi.mock('../src/main/feishu/media', () => ({
  createImageSyncContext: vi.fn((settings: unknown) => ({ settings, uploads: 0, maxUploads: 200 })),
  decideImageValue: mockDecideImageValue,
  applyImageDecision: mockApplyImageDecision
}))

import { resetFeishuSyncState, syncToFeishu, testFeishu } from '../src/main/feishu/sync'

const CONFIG: FeishuSettings = {
  enabled: true,
  appId: 'cli_a1',
  appSecret: 'secret',
  appToken: 'appTOKEN',
  tableId: 'tblXYZ'
}

function found(name: string): QueryResult {
  return {
    platform: 'discogs', name, artist: 'Artist',
    priceMin: 10, priceMax: 20, coverUrl: 'https://img/a.jpg',
    link: 'https://discogs/a', status: 'found'
  }
}

const oneRow = (name: string) => ({ catalogNumber: 'X-1', results: [found(name)] })

function syncDetail(catalog: string, name: string, condition = '', stockLocation = ''): string {
  const groups: string[][] = [
    [`Artist ${name}`],
    condition ? [`品相: ${condition}`] : [],
    [`目录号: ${catalog}`],
    [DETAIL_TEXT_STOCK_NOTE],
    stockLocation ? [`编号: ${stockLocation}`] : []
  ]
  return groups.filter(group => group.length > 0).map(group => group.join('\n')).join('\n\n')
}

beforeEach(() => {
  vi.resetAllMocks()
  deleteSetting('feishu')
  resetFeishuSyncState()
  mockEnsureFields.mockResolvedValue(new Map<string, number>())
  mockFindRecordIds.mockResolvedValue(new Map())
  mockFindArchivedResults.mockResolvedValue(new Map())
  mockFindStoredListingFields.mockResolvedValue(new Map())
  mockBatchCreate.mockImplementation(async (_settings, records: unknown[]) =>
    (records as unknown[]).map((_, index) => `rec-new-${index}`))
  mockBatchUpdate.mockImplementation(async (_settings, updates: unknown[]) => (updates as unknown[]).length)
  mockTestConnection.mockResolvedValue({ ok: true, message: '连接成功' })
  mockDecideImageValue.mockResolvedValue({ action: 'keep-url' })
  mockApplyImageDecision.mockImplementation((fields, column, decision) => {
    const result: Record<string, unknown> = { ...fields }
    if (decision.action === 'write-attachment') result[column] = decision.value
    else if (decision.action === 'omit') delete result[column]
    return result
  })
})

describe('syncToFeishu', () => {
  it('skips silently when the master switch is off', async () => {
    setSetting('feishu', { ...CONFIG, enabled: false })
    const result = await syncToFeishu({ rows: [oneRow('A')] })
    expect(result.status).toBe('skipped')
    expect(mockEnsureFields).not.toHaveBeenCalled()
  })

  it('skips silently when any credential is missing', async () => {
    setSetting('feishu', { ...CONFIG, tableId: '  ' })
    const result = await syncToFeishu({ rows: [oneRow('A')] })
    expect(result.status).toBe('skipped')
    expect(mockEnsureFields).not.toHaveBeenCalled()
  })

  it('skips silently for an empty batch', async () => {
    setSetting('feishu', CONFIG)
    expect((await syncToFeishu({ rows: [] })).status).toBe('skipped')
    expect(mockEnsureFields).not.toHaveBeenCalled()
  })

  it('streams monotonic progress phases without changing the outcome', async () => {
    setSetting('feishu', CONFIG)
    const phases: Array<[string, number]> = []
    const result = await syncToFeishu({ rows: [oneRow('A')] }, (phase, percent) => {
      phases.push([phase, percent])
    })
    expect(result.status).toBe('ok')
    expect(phases[0]).toEqual(['validating', 10])
    expect(phases.at(-1)).toEqual(['done', 100])
    expect(phases.map(([, percent]) => percent)).toEqual(
      [...phases].map(([, percent]) => percent).sort((a, b) => a - b)
    )
    expect(phases.some(([phase]) => phase === 'writing')).toBe(true)
  })

  it('ignores a throwing progress callback', async () => {
    setSetting('feishu', CONFIG)
    const result = await syncToFeishu({ rows: [oneRow('A')] }, () => {
      throw new Error('progress listener failed')
    })
    expect(result.status).toBe('ok')
  })

  it('creates new rows and updates existing ones, reporting counts', async () => {
    setSetting('feishu', CONFIG)
    mockFindRecordIds.mockResolvedValue(new Map([['X-2', 'rec-2']]))

    const result = await syncToFeishu({
      rows: [
        { catalogNumber: 'X-1', results: [found('New')] },
        { catalogNumber: 'X-2', results: [found('Existing')] }
      ]
    })

    expect(result).toEqual({ status: 'ok', created: 1, updated: 1, failed: 0 })
    expect(mockEnsureFields).toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 'tblXYZ' }),
      expect.arrayContaining(['detail']),
      expect.anything()
    )
    expect(FEISHU_AUTO_FIELDS).toContain('detail')
    expect(mockFindRecordIds).toHaveBeenCalledWith(expect.objectContaining({ tableId: 'tblXYZ' }), ['X-1', 'X-2'])
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect(created).toHaveLength(1)
    expect(created[0]['编号']).toBe('X-1')
    expect(created[0].detail).toBe(syncDetail('X-1', 'New'))
    // Literal anchor so the integration expectation does not only mirror the helper.
    expect(created[0].detail).toBe([
      'Artist New', '', '目录号: X-1', '', DETAIL_TEXT_STOCK_NOTE
    ].join('\n'))
    expect(created[0].detail).not.toContain('—')
    expect(JSON.parse(created[0].priceAll)).toEqual({ discogs: { priceMin: 10, priceMax: 20 } })
    const updated = mockBatchUpdate.mock.calls[0][1] as Array<{ record_id: string; fields: Record<string, string> }>
    expect(updated[0].record_id).toBe('rec-2')
    expect(updated[0].fields.detail).toBe(syncDetail('X-2', 'Existing'))
  })

  it('rebuilds detail with stored 品相 / 库存位置 the dialog did not send', async () => {
    setSetting('feishu', CONFIG)
    mockFindStoredListingFields.mockResolvedValue(
      new Map([['X-1', { condition: '九成新', stockLocation: 'B-2' }]])
    )
    await syncToFeishu({ rows: [oneRow('New')] })
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect(created[0].detail).toBe(syncDetail('X-1', 'New', '九成新', 'B-2'))
  })

  it('still archives when the stored-fields read fails', async () => {
    setSetting('feishu', CONFIG)
    mockFindStoredListingFields.mockRejectedValue(new Error('offline'))
    const result = await syncToFeishu({ rows: [oneRow('New')] })
    expect(result.status).toBe('ok')
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect(created[0].detail).toBe(syncDetail('X-1', 'New'))
  })

  it('keeps an existing row\'s detail column when the stored-fields read fails', async () => {
    setSetting('feishu', CONFIG)
    mockFindRecordIds.mockResolvedValue(new Map([['X-1', 'rec-1']]))
    mockFindStoredListingFields.mockRejectedValue(new Error('offline'))
    const result = await syncToFeishu({ rows: [oneRow('New')] })
    expect(result.status).toBe('ok')
    const updated = mockBatchUpdate.mock.calls[0][1] as Array<{ record_id: string; fields: Record<string, string> }>
    expect(updated[0].record_id).toBe('rec-1')
    expect(updated[0].fields).not.toHaveProperty('detail')
    expect(updated[0].fields.name).toBe('New')
  })

  it('rebuilds detail from dialog values even when the stored-fields read fails', async () => {
    setSetting('feishu', CONFIG)
    mockFindRecordIds.mockResolvedValue(new Map([['X-1', 'rec-1']]))
    mockFindStoredListingFields.mockRejectedValue(new Error('offline'))
    const result = await syncToFeishu({
      rows: [{
        ...oneRow('New'),
        manual: {
          name: 'Edited',
          artist: 'Artist',
          details: { label: null, format: null, country: null, released: null, genre: null },
          coverUrl: null,
          priceCNY: null,
          priceUSD: null,
          condition: '全新',
          stockLocation: 'C-9'
        }
      }]
    })
    expect(result.status).toBe('ok')
    const updated = mockBatchUpdate.mock.calls[0][1] as Array<{ record_id: string; fields: Record<string, string> }>
    expect(updated[0].fields.detail).toContain('品相: 全新')
    expect(updated[0].fields.detail).toContain('编号: C-9')
  })

  it('creates the 已上架 checkbox column but never overwrites its value on sync', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([[FEISHU_LISTED_FIELD, FEISHU_FIELD_TYPE_CHECKBOX]]))

    const result = await syncToFeishu({ rows: [oneRow('Fresh')] })

    expect(result.status).toBe('ok')
    const call = mockEnsureFields.mock.calls[0] as [
      unknown, string[], { fieldTypes: Record<string, number> }
    ]
    expect(call[1]).toContain(FEISHU_LISTED_FIELD)
    expect(call[2].fieldTypes[FEISHU_LISTED_FIELD]).toBe(FEISHU_FIELD_TYPE_CHECKBOX)
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect(created[0][FEISHU_LISTED_FIELD]).toBeUndefined()
  })

  it('reads back the archive and merges it into resultsJson by platform', async () => {
    setSetting('feishu', CONFIG)
    const archived: QueryResult = {
      platform: 'smartSearch', name: 'Archived', artist: 'A', priceMin: 30, priceMax: 40,
      coverUrl: 'https://img/cdjapan.jpg', link: 'https://cdjapan/a', status: 'found'
    }
    mockFindArchivedResults.mockResolvedValue(new Map([['X-1', JSON.stringify([archived])]]))

    const result = await syncToFeishu({ rows: [oneRow('Fresh')] })

    expect(result.status).toBe('ok')
    expect(mockFindArchivedResults).toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 'tblXYZ' }), ['X-1']
    )
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    const parsed = JSON.parse(created[0].resultsJson) as QueryResult[]
    expect(parsed.map(r => r.platform)).toEqual(['discogs', 'smartSearch'])
    // priceAll, name and detail must describe the same merged channel set.
    expect(JSON.parse(created[0].priceAll)).toEqual({
      discogs: { priceMin: 10, priceMax: 20 },
      smartSearch: { priceMin: 30, priceMax: 40 }
    })
    expect(created[0].name).toBe('Fresh')
  })

  it('retries a transient archive read failure once', async () => {
    setSetting('feishu', CONFIG)
    mockFindArchivedResults.mockRejectedValueOnce(new Error('temporary blip'))

    const result = await syncToFeishu({ rows: [oneRow('Fresh')] })

    expect(result.status).toBe('ok')
    expect(mockFindArchivedResults).toHaveBeenCalledTimes(2)
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect((JSON.parse(created[0].resultsJson) as QueryResult[]).map(r => r.platform)).toEqual(['discogs'])
  })

  it('still archives NEW rows when the archive read keeps failing', async () => {
    setSetting('feishu', CONFIG)
    mockFindArchivedResults.mockRejectedValue(new Error('search timeout'))

    const result = await syncToFeishu({ rows: [oneRow('Fresh')] })

    expect(result.status).toBe('ok')
    expect(result.created).toBe(1)
    expect(mockFindArchivedResults).toHaveBeenCalledTimes(2)
    // New rows have no historical cell to preserve, so the full JSON is safe.
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect((JSON.parse(created[0].resultsJson) as QueryResult[]).map(r => r.platform)).toEqual(['discogs'])
  })

  it('never overwrites an existing row resultsJson when the archive read keeps failing', async () => {
    setSetting('feishu', CONFIG)
    mockFindRecordIds.mockResolvedValue(new Map([['X-2', 'rec-2']]))
    mockFindArchivedResults.mockRejectedValue(new Error('search timeout'))

    const result = await syncToFeishu({
      rows: [
        { catalogNumber: 'X-1', results: [found('New')] },
        { catalogNumber: 'X-2', results: [found('Existing')] }
      ]
    })

    expect(result).toEqual({ status: 'ok', created: 1, updated: 1, failed: 0 })
    expect(mockFindArchivedResults).toHaveBeenCalledTimes(2)
    // Existing row: omit the key so Feishu keeps the previously archived channels.
    const updated = mockBatchUpdate.mock.calls[0][1] as Array<{ record_id: string; fields: Record<string, string> }>
    expect(updated[0].fields).not.toHaveProperty('resultsJson')
    expect(updated[0].fields.name).toBe('Existing')
    expect(updated[0].fields.priceAll).toBeDefined()
    // New row: nothing to preserve, so the full JSON is still written.
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect(created[0]).toHaveProperty('resultsJson')
  })

  it('deduplicates catalog numbers within one batch (last row wins)', async () => {
    setSetting('feishu', CONFIG)
    const result = await syncToFeishu({ rows: [oneRow('First'), oneRow('Second')] })
    expect(result.created).toBe(1)
    expect(mockFindRecordIds).toHaveBeenCalledWith(expect.anything(), ['X-1'])
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, string>>
    expect(created[0].name).toBe('Second')
  })

  it('serializes overlapping syncs so the second one updates what the first created', async () => {
    setSetting('feishu', CONFIG)
    let release!: () => void
    mockEnsureFields.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(new Map<string, number>())
    }))

    const first = syncToFeishu({ rows: [oneRow('A')] })
    const second = syncToFeishu({ rows: [oneRow('B')] })
    await Promise.resolve()
    expect(mockEnsureFields).toHaveBeenCalledTimes(1)
    expect(mockBatchCreate).not.toHaveBeenCalled()

    release()
    const [r1, r2] = await Promise.all([first, second])
    expect(r1).toEqual({ status: 'ok', created: 1, updated: 0, failed: 0 })
    expect(r2).toEqual({ status: 'ok', created: 0, updated: 1, failed: 0 })
    expect(mockEnsureFields).toHaveBeenCalledTimes(2)
    expect(mockBatchCreate).toHaveBeenCalledTimes(1)
    expect(mockBatchUpdate).toHaveBeenCalledTimes(1)
    expect((mockBatchUpdate.mock.calls[0][1] as Array<{ record_id: string }>)[0].record_id).toBe('rec-new-0')
  })

  it('never inserts when findRecordIds already knows the record', async () => {
    setSetting('feishu', CONFIG)
    mockFindRecordIds.mockResolvedValue(new Map([['X-1', 'rec-existing']]))

    const result = await syncToFeishu({ rows: [oneRow('Existing')] })

    expect(result).toEqual({ status: 'ok', created: 0, updated: 1, failed: 0 })
    expect(mockBatchCreate).not.toHaveBeenCalled()
    expect((mockBatchUpdate.mock.calls[0][1] as Array<{ record_id: string }>)[0].record_id).toBe('rec-existing')
  })

  it('turns failures into an error outcome and leaves the queue usable', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockRejectedValueOnce(new Error('network down'))

    const failed = await syncToFeishu({ rows: [oneRow('A')] })
    expect(failed.status).toBe('error')
    expect(failed.message).toContain('network down')
    expect(mockBatchCreate).not.toHaveBeenCalled()

    const recovered = await syncToFeishu({ rows: [oneRow('B')] })
    expect(recovered.status).toBe('ok')
  })

  it('surfaces the primary-field guidance as a sync error', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockRejectedValueOnce(new Error('飞书多维表格的主字段（首列）必须命名为「编号」'))

    const result = await syncToFeishu({ rows: [oneRow('A')] })
    expect(result.status).toBe('error')
    expect(result.message).toContain('主字段（首列）必须命名为「编号」')
    expect(mockBatchCreate).not.toHaveBeenCalled()
  })
})

describe('syncToFeishu image decisions', () => {
  it('passes the actual field type to the decision and writes a file_token list', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['coverUrl', 17]]))
    mockDecideImageValue.mockResolvedValue({ action: 'write-attachment', value: [{ file_token: 'tok-1' }] })

    const result = await syncToFeishu({ rows: [oneRow('A')] })

    expect(result.status).toBe('ok')
    expect(mockEnsureFields).toHaveBeenCalledWith(
      expect.anything(),
      [...FEISHU_AUTO_FIELDS, FEISHU_LISTED_FIELD],
      expect.objectContaining({
        fieldTypes: expect.objectContaining({
          coverUrl: 17,
          priceCNY: 2,
          priceUSD: 2,
          '数量': 2,
          [FEISHU_LISTED_FIELD]: FEISHU_FIELD_TYPE_CHECKBOX
        }),
        onCreated: expect.any(Function)
      })
    )
    expect(mockDecideImageValue).toHaveBeenCalledWith(
      expect.anything(), 'https://img/a.jpg', 'coverUrl', 17
    )
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0].coverUrl).toEqual([{ file_token: 'tok-1' }])
  })

  it('omits the image column entirely (never a URL string) when the decision says omit', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['coverUrl', 17]]))
    mockDecideImageValue.mockResolvedValue({ action: 'omit' })

    await syncToFeishu({ rows: [oneRow('A')] })

    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0]).not.toHaveProperty('coverUrl')
  })
})

describe('manual 入库 number columns', () => {
  const manual = {
    name: 'Edited',
    artist: 'Artist',
    details: { label: null, format: null, country: null, released: null, genre: null },
    coverUrl: null,
    priceCNY: 88.5,
    priceUSD: 12.25,
    quantity: 3,
    stockLocation: 'A-1'
  }

  it('writes numbers into number columns and the stock text as-is', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['priceCNY', 2], ['priceUSD', 2], ['数量', 2], ['coverUrl', 17]]))
    const result = await syncToFeishu({ rows: [{ ...oneRow('A'), manual }] })
    expect(result.status).toBe('ok')
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0].priceCNY).toBe(88.5)
    expect(created[0].priceUSD).toBe(12.25)
    expect(created[0]['数量']).toBe(3)
    expect(created[0]['库存位置']).toBe('A-1')
  })

  it('downgrades a number to text when a legacy column is still text', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['priceCNY', 1], ['priceUSD', 2], ['数量', 1]]))
    const result = await syncToFeishu({ rows: [{ ...oneRow('A'), manual }] })
    expect(result.status).toBe('ok')
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0].priceCNY).toBe('88.5')
    expect(created[0].priceUSD).toBe(12.25)
    expect(created[0]['数量']).toBe('3')
  })

  it('fails with an actionable message when a user-entered column is not writable', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['priceCNY', 2], ['priceUSD', 2], ['数量', 19]]))
    const result = await syncToFeishu({ rows: [{ ...oneRow('A'), manual }] })
    expect(result.status).toBe('error')
    expect(result.message).toContain('「数量」列')
    expect(result.message).toContain('数字或文本列')
    expect(mockBatchCreate).not.toHaveBeenCalled()
    expect(mockDecideImageValue).not.toHaveBeenCalled()
  })

  it('silently skips an automatic 最后更新时间 column', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['数量', 2], ['最后更新时间', 1001]]))
    const result = await syncToFeishu({ rows: [{ ...oneRow('A'), manual }] })
    expect(result.status).toBe('ok')
    expect(result.message).toBeUndefined()
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0]).not.toHaveProperty('最后更新时间')
    expect(created[0]['数量']).toBe(3)
  })

  it('stringifies numbers into text columns instead of dropping them', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([
      ['priceCNY', 1], ['priceUSD', 2], ['数量', 1], ['最后更新时间', 1]
    ]))
    const result = await syncToFeishu({ rows: [{ ...oneRow('A'), manual }] })
    expect(result.status).toBe('ok')
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0].priceCNY).toBe('88.5')
    expect(created[0]['数量']).toBe('3')
    expect(typeof created[0]['最后更新时间']).toBe('string')
  })

  it('does not write 数量 when the dialog left it empty', async () => {
    setSetting('feishu', CONFIG)
    mockEnsureFields.mockResolvedValue(new Map([['数量', 2]]))
    const result = await syncToFeishu({
      rows: [{ ...oneRow('A'), manual: { ...manual, quantity: undefined } }]
    })
    expect(result.status).toBe('ok')
    const created = mockBatchCreate.mock.calls[0][1] as Array<Record<string, unknown>>
    expect(created[0]).not.toHaveProperty('数量')
  })
})

describe('testFeishu', () => {
  it('rejects incomplete config without making a request', async () => {
    expect(await testFeishu(DEFAULT_FEISHU_SETTINGS)).toMatchObject({ ok: false })
    expect(mockTestConnection).not.toHaveBeenCalled()
  })

  it('probes with trimmed credentials even while syncing is disabled', async () => {
    const result = await testFeishu({ ...CONFIG, enabled: false, appToken: '  appTOKEN  ' })
    expect(result).toEqual({ ok: true, message: '连接成功' })
    expect(mockTestConnection).toHaveBeenCalledWith(expect.objectContaining({ appToken: 'appTOKEN' }))
  })
})

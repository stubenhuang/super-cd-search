import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { QueryResult } from '../src/shared/types'

const { mockListRecords, mockReadSettings, mockListFields } = vi.hoisted(() => ({
  mockListRecords: vi.fn(),
  mockReadSettings: vi.fn(),
  mockListFields: vi.fn()
}))

vi.mock('../src/main/feishu/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/feishu/client')>()
  return {
    ...actual,
    listRecords: mockListRecords,
    listFields: mockListFields,
    readFeishuSettings: mockReadSettings
  }
})

import { loadListingArchive, parseArchiveRecords, parseDetailRecord } from '../src/main/feishu/archive-list'
import { resetArchiveFieldSet } from '../src/main/feishu/field-set'

const CONFIGured = {
  enabled: true,
  appId: 'cli_a1',
  appSecret: 'secret',
  appToken: 'appTOKEN',
  tableId: 'tblXYZ',
}

function queryResult(extra: Partial<QueryResult> = {}): QueryResult {
  return {
    platform: 'discogs',
    name: 'Animals',
    artist: 'Pink Floyd',
    priceMin: 10,
    priceMax: 20,
    coverUrl: 'https://img.example/cover.jpg',
    link: 'https://example.com/item',
    status: 'found',
    details: { label: 'EMI', format: 'CD', country: 'Japan', released: '1977', genre: 'Rock' },
    ...extra
  }
}

function record(catalog: string, fields: Record<string, unknown>, createdTime?: number | null) {
  return { record_id: catalog, fields, ...(createdTime === undefined ? {} : { createdTime }) }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetArchiveFieldSet()
  mockListFields.mockResolvedValue([
    { field_name: '编号', is_primary: true, type: 1 },
    { field_name: 'resultsJson', is_primary: false, type: 1 },
    { field_name: '已上架', is_primary: false, type: 7 },
    { field_name: '数量', is_primary: false, type: 2 },
    { field_name: '最后更新时间', is_primary: false, type: 2 }
  ])
})

describe('parseArchiveRecords', () => {
  it('prefers 入库-confirmed columns over the older scraper archive', () => {
    const results = [queryResult(), queryResult({ platform: 'ebay' })]
    const rows = parseArchiveRecords([
      record('SICP-6480', {
        '编号': 'SICP-6480',
        name: '重新编辑的标题',
        artist: '重新编辑的艺术家',
        label: '新厂牌',
        format: 'SACD',
        coverUrl: [{ file_token: 'attachment-token' }],
        resultsJson: JSON.stringify(results)
      })
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.catalogNumber).toBe('SICP-6480')
    // A re-入库 must show up immediately: the confirmed columns win.
    expect(rows[0]?.name).toBe('重新编辑的标题')
    expect(rows[0]?.artist).toBe('重新编辑的艺术家')
    expect(rows[0]?.details.label).toBe('新厂牌')
    expect(rows[0]?.details.format).toBe('SACD')
    // Columns the dialog did not touch still fall back to the archive.
    expect(rows[0]?.details.genre).toBe('Rock')
    // The attachment is the latest cover; no stale CDN URL is exposed.
    expect(rows[0]?.coverUrl).toBeNull()
    expect(rows[0]?.coverFileToken).toBe('attachment-token')
    expect(rows[0]?.results).toHaveLength(2)
    expect(rows[0]?.status).toBe('found')
  })

  it('falls back to resultsJson for legacy rows without confirmed columns', () => {
    const rows = parseArchiveRecords([
      record('OLD-1', {
        '编号': 'OLD-1',
        resultsJson: JSON.stringify([queryResult()])
      })
    ])
    expect(rows[0]).toMatchObject({
      name: 'Animals',
      artist: 'Pink Floyd',
      coverUrl: 'https://img.example/cover.jpg',
      coverFileToken: null
    })
    expect(rows[0]?.details.label).toBe('EMI')
  })

  it('falls back to readable columns for legacy rows', () => {
    const rows = parseArchiveRecords([
      record('TOCP-1', {
        '编号': [{ text: 'TOCP-1', type: 'text' }],
        name: 'Legacy Album',
        artist: 'Legacy Artist',
        status: 'not_found',
        label: 'Legacy Label',
        released: '1999'
      })
    ])
    expect(rows[0]).toMatchObject({
      catalogNumber: 'TOCP-1',
      name: 'Legacy Album',
      artist: 'Legacy Artist',
      status: 'not_found'
    })
    expect(rows[0]?.details.label).toBe('Legacy Label')
    expect(rows[0]?.details.released).toBe('1999')
    expect(rows[0]?.details.format).toBeNull()
    expect(rows[0]?.results).toEqual([])
    expect(rows[0]?.coverUrl).toBeNull()
  })

  it('skips rows without a catalog number and deduplicates', () => {
    const rows = parseArchiveRecords([
      record('empty', { name: 'No catalog' }),
      record('dup', { '编号': 'SICP-1', name: 'First' }),
      record('dup2', { '编号': 'SICP-1', name: 'Second' }),
      record('other', { '编号': 'SICP-2', name: 'Second catalog' })
    ])
    expect(rows.map(row => row.catalogNumber)).toEqual(['SICP-1', 'SICP-2'])
    expect(rows[0]?.name).toBe('First')
  })

  it('ignores malformed resultsJson without throwing', () => {
    const rows = parseArchiveRecords([
      record('BAD-1', { '编号': 'BAD-1', resultsJson: '{not json', name: 'Fallback' })
    ])
    expect(rows[0]?.name).toBe('Fallback')
    expect(rows[0]?.results).toEqual([])
  })

  it('restores creation time, listed flag and record id, oldest first', () => {
    const rows = parseArchiveRecords([
      record('NEW-1', { '编号': 'NEW-1', '已上架': true }, 1_700_000_000_000),
      record('OLD-1', { '编号': 'OLD-1', '已上架': [{ text: 'false', type: 'text' }] }, 1_600_000_000_000),
      record('LEGACY-1', { '编号': 'LEGACY-1' })
    ])
    expect(rows.map(row => row.catalogNumber)).toEqual(['OLD-1', 'NEW-1', 'LEGACY-1'])
    expect(rows[1]).toMatchObject({ createdAt: 1_700_000_000_000, listed: true, recordId: 'NEW-1' })
    expect(rows[0]?.listed).toBe(false)
    expect(rows[2]?.createdAt).toBeNull()
    expect(rows[2]?.listed).toBe(false)
    expect(rows[2]?.recordId).toBe('LEGACY-1')
  })

  it('reads manual prices and 最后更新时间, sorting by the effective time', () => {
    const rows = parseArchiveRecords([
      record('A', { '编号': 'A', priceCNY: '88.5', priceUSD: 12, '数量': 5, '最后更新时间': '1700000000000' }, 1_600_000_000_000),
      record('B', { '编号': 'B', priceCNY: [{ text: '99' }], priceUSD: 'bad', '数量': [{ text: '7' }], '最后更新时间': null }, 1_650_000_000_000),
      record('C', { '编号': 'C', priceCNY: -1, priceUSD: Number.NaN, '数量': -1, '最后更新时间': 'oops' }, 1_500_000_000_000)
    ])
    expect(rows.map(row => row.catalogNumber)).toEqual(['C', 'B', 'A'])
    // A's stamped time (1700...) wins over its creation time (1600...).
    expect(rows[2]).toMatchObject({ priceCNY: 88.5, priceUSD: 12, quantity: 5, lastUpdated: 1_700_000_000_000 })
    expect(rows[1]).toMatchObject({ priceCNY: 99, priceUSD: null, quantity: 7, lastUpdated: null })
    expect(rows[0]).toMatchObject({ priceCNY: null, priceUSD: null, quantity: null, lastUpdated: null })
    // Same joined-segment rule as the 入库 dialog's snapshot read.
    expect(parseDetailRecord(record('D', {
      '编号': 'D', '数量': [{ text: '1' }, { text: '2' }]
    }))?.quantity).toBe(12)
  })

  it('restores attachment covers, 品相 and 库存位置 for not_found rows', () => {
    const rows = parseArchiveRecords([
      record('NF-1', {
        '编号': 'NF-1',
        status: 'not_found',
        coverUrl: [{ file_token: 'token_abc-123' }],
        '品相': [{ text: '良好', type: 'text' }],
        '库存位置': 'xy-1',
        resultsJson: JSON.stringify([queryResult({ status: 'not_found', coverUrl: null, name: null })])
      })
    ])
    expect(rows[0]).toMatchObject({
      status: 'not_found',
      coverUrl: null,
      coverFileToken: 'token_abc-123',
      condition: '良好',
      stockLocation: 'xy-1'
    })
  })

  it('uses the attachment cover and accepts legacy text URL columns', () => {
    const rows = parseArchiveRecords([
      record('A-1', {
        '编号': 'A-1',
        coverUrl: [{ file_token: 'tok_1' }],
        resultsJson: JSON.stringify([queryResult()])
      }),
      record('A-2', {
        '编号': 'A-2',
        coverUrl: 'https://img.example/legacy.jpg'
      }),
      record('A-3', {
        '编号': 'A-3',
        coverUrl: [{ file_token: '../evil' }]
      })
    ])
    expect(rows.find(row => row.catalogNumber === 'A-1')).toMatchObject({
      // Attachment wins: the resultsJson URL may be the previous cover.
      coverUrl: null,
      coverFileToken: 'tok_1'
    })
    expect(rows.find(row => row.catalogNumber === 'A-2')).toMatchObject({
      coverUrl: 'https://img.example/legacy.jpg',
      coverFileToken: null,
      condition: null,
      stockLocation: null
    })
    expect(rows.find(row => row.catalogNumber === 'A-3')?.coverFileToken).toBeNull()
  })
})

describe('loadListingArchive', () => {
  it('reports an unconfigured Feishu sink', async () => {
    mockReadSettings.mockReturnValue({ ...CONFIGured, enabled: false })
    const result = await loadListingArchive()
    expect(result.status).toBe('unconfigured')
    expect(result.items).toEqual([])
    expect(mockListRecords).not.toHaveBeenCalled()
  })

  it('lists archive rows', async () => {
    mockReadSettings.mockReturnValue(CONFIGured)
    mockListRecords.mockResolvedValue([
      record('SICP-1', { '编号': 'SICP-1', resultsJson: JSON.stringify([queryResult()]) })
    ])
    const result = await loadListingArchive()
    expect(result.status).toBe('ok')
    expect(result.items[0]?.catalogNumber).toBe('SICP-1')
    // Compact summary: resultsJson is not requested or parsed here.
    expect(result.items[0]).not.toHaveProperty('results')
    expect(mockListRecords).toHaveBeenCalledWith(CONFIGured, expect.objectContaining({
      pageSize: 500,
      automaticFields: true,
      fieldNames: expect.arrayContaining(['编号', '已上架', '最后更新时间'])
    }))
    const fieldNames = mockListRecords.mock.calls[0][1].fieldNames as string[]
    expect(fieldNames).not.toContain('数量')
  })

  it('degrades to an error status when the API fails', async () => {
    mockReadSettings.mockReturnValue(CONFIGured)
    mockListRecords.mockRejectedValue(new Error('offline'))
    const result = await loadListingArchive()
    expect(result.status).toBe('error')
    expect(result.message).toContain('offline')
    expect(result.items).toEqual([])
  })
})

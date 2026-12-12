import { describe, it, expect } from 'vitest'
import {
  parseArchiveRecords,
  parseDetailRecord,
  parseSummaryRecord,
  parseSummaryRecords
} from '../src/main/feishu/archive-list'
import type { FeishuRecord } from '../src/main/feishu/client'

function record(
  catalog: string,
  fields: Record<string, unknown>,
  createdTime?: number
): FeishuRecord {
  return { record_id: `rec-${catalog}`, fields, ...(createdTime === undefined ? {} : { createdTime }) }
}

const ARCHIVED = JSON.stringify([
  { platform: 'discogs', status: 'found', name: 'Animals', coverUrl: 'https://img.example/cover.jpg' }
])

describe('summary parsing', () => {
  it('skips resultsJson fallbacks on the compact row', () => {
    const row = record('SICP-1', { 编号: 'SICP-1', resultsJson: ARCHIVED }, 1000)
    const summary = parseSummaryRecord(row)
    expect(summary).toMatchObject({
      catalogNumber: 'SICP-1',
      name: null,
      artist: null,
      status: null,
      coverUrl: null,
      coverFileToken: null,
      listed: false,
      createdAt: 1000,
      recordId: 'rec-SICP-1'
    })
    expect(summary).not.toHaveProperty('results')
    expect(summary).not.toHaveProperty('details')
    // The full detail read restores the legacy fallbacks.
    expect(parseDetailRecord(row)).toMatchObject({
      name: 'Animals', status: 'found', coverUrl: 'https://img.example/cover.jpg'
    })
  })

  it('keeps confirmed columns, attachment tokens and legacy URL columns', () => {
    const summary = parseSummaryRecord(record('A-1', {
      编号: 'A-1', name: 'Confirmed', artist: 'Artist', status: 'found',
      coverUrl: [{ file_token: 'tok_1' }], 已上架: true,
      最后更新时间: 5000, resultsJson: ARCHIVED
    }, 1000))
    expect(summary).toMatchObject({
      name: 'Confirmed', artist: 'Artist', status: 'found',
      coverUrl: null, coverFileToken: 'tok_1', listed: true,
      lastUpdated: 5000, createdAt: 1000
    })
    const legacy = parseSummaryRecord(record('A-2', {
      编号: 'A-2', coverUrl: 'https://img.example/legacy.jpg'
    }))
    expect(legacy?.coverUrl).toBe('https://img.example/legacy.jpg')
    expect(legacy?.coverFileToken).toBeNull()
  })

  it('dedupes case-insensitively and sorts by effective time', () => {
    const rows = parseSummaryRecords([
      record('B', { 编号: 'B', 最后更新时间: 3000 }),
      record('a', { 编号: 'a' }, 1000),
      record('A', { 编号: 'A' }, 9999), // duplicate of 'a'
      record('C', { 编号: 'C' }, 2000)
    ])
    expect(rows.map(row => row.catalogNumber)).toEqual(['a', 'C', 'B'])
  })

  it('returns null for rows without a catalog number', () => {
    expect(parseSummaryRecord(record('X', { name: 'no catalog' }))).toBeNull()
    expect(parseDetailRecord(record('X', {}))).toBeNull()
  })
})

describe('detail parsing', () => {
  it('produces the full 18-field item with column overrides', () => {
    const item = parseDetailRecord(record('D-1', {
      编号: 'D-1', name: 'Dialog', label: 'EMI', 品相: '良好',
      库存位置: 'xy-1', priceCNY: 88, priceUSD: 12.5, 数量: 5,
      resultsJson: ARCHIVED
    }, 1000))
    expect(item).toMatchObject({
      catalogNumber: 'D-1', name: 'Dialog', condition: '良好',
      stockLocation: 'xy-1', priceCNY: 88, priceUSD: 12.5, quantity: 5,
      details: { label: 'EMI' }
    })
    expect(parseDetailRecord(record('D-2', { 编号: 'D-2' }))?.quantity).toBeNull()
    expect(item?.results).toHaveLength(1)
    expect(parseArchiveRecords([record('D-1', { 编号: 'D-1' })]))
      .toEqual([parseDetailRecord(record('D-1', { 编号: 'D-1' }))])
  })
})

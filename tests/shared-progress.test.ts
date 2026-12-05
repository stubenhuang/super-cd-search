import { describe, it, expect } from 'vitest'
import {
  makeProgressKey,
  parseProgressKey,
  isTerminalStatus,
  buildProgressByCatalog
} from '../src/shared/progress'

describe('makeProgressKey / parseProgressKey', () => {
  it('round-trips a catalog number and platform', () => {
    expect(makeProgressKey('TOCP-53001', 'discogs')).toBe('TOCP-53001:discogs')
    expect(parseProgressKey('TOCP-53001:discogs')).toEqual({
      catalogNumber: 'TOCP-53001',
      platform: 'discogs'
    })
  })

  it('parses keys whose catalog number contains no colon but platform does not', () => {
    expect(parseProgressKey('BVCP-21002:ebay')).toEqual({
      catalogNumber: 'BVCP-21002',
      platform: 'ebay'
    })
  })

  it('returns null for a key without a separator', () => {
    expect(parseProgressKey('TOCP-53001')).toBeNull()
  })

  it('returns null for an empty catalog number (key starts with separator)', () => {
    expect(parseProgressKey(':discogs')).toBeNull()
  })

  it('returns null for an empty platform (key ends with separator)', () => {
    expect(parseProgressKey('TOCP-53001:')).toBeNull()
  })
})

describe('isTerminalStatus', () => {
  it('treats complete / not_found / error / challenge as terminal', () => {
    for (const status of ['complete', 'not_found', 'error', 'challenge']) {
      expect(isTerminalStatus(status)).toBe(true)
    }
  })

  it('treats loading / pending / undefined as not terminal', () => {
    expect(isTerminalStatus('loading')).toBe(false)
    expect(isTerminalStatus('pending')).toBe(false)
    expect(isTerminalStatus(undefined)).toBe(false)
  })
})

describe('buildProgressByCatalog', () => {
  it('aggregates statuses into a catalog -> platform map', () => {
    const statuses = new Map<string, string>([
      ['A:discogs', 'complete'],
      ['A:ebay', 'not_found'],
      ['B:discogs', 'loading']
    ])
    const result = buildProgressByCatalog(statuses, ['discogs', 'ebay'])
    expect(result.get('A')?.get('discogs')).toBe('complete')
    expect(result.get('A')?.get('ebay')).toBe('not_found')
    expect(result.get('B')?.get('discogs')).toBe('loading')
    expect(result.get('B')?.has('ebay')).toBe(false)
  })

  it('filters out platforms outside the allowlist', () => {
    const statuses = new Map<string, string>([
      ['A:discogs', 'complete'],
      ['A:cdjapan', 'complete']
    ])
    const result = buildProgressByCatalog(statuses, ['discogs'])
    expect(result.get('A')?.size).toBe(1)
    expect(result.get('A')?.has('cdjapan')).toBe(false)
  })

  it('ignores malformed keys', () => {
    const statuses = new Map<string, string>([
      ['no-separator', 'complete'],
      [':empty-catalog', 'complete'],
      ['empty-platform:', 'complete']
    ])
    expect(buildProgressByCatalog(statuses, ['discogs']).size).toBe(0)
  })
})

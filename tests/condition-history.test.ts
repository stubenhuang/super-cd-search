import { describe, it, expect } from 'vitest'
import {
  CONDITION_HISTORY_MAX,
  matchConditionHistory,
  normalizeConditionHistory,
  recordCondition
} from '../src/shared/conditionHistory'

describe('normalizeConditionHistory', () => {
  it('drops junk, trims values, dedupes and keeps newest-first order', () => {
    expect(normalizeConditionHistory([
      { value: '  全新  ', at: 20 },
      null,
      { value: '', at: 19 },
      { value: '全新', at: 18 },
      { value: 42, at: 17 },
      { value: '九成新' }
    ], 100)).toEqual([
      { value: '全新', at: 20 },
      { value: '九成新', at: 99 }
    ])
  })

  it('returns [] for a missing/malformed setting and caps at 1000', () => {
    expect(normalizeConditionHistory(undefined)).toEqual([])
    const many = Array.from({ length: CONDITION_HISTORY_MAX + 5 }, (_, i) => ({
      value: `状态${i}`, at: i
    }))
    expect(normalizeConditionHistory(many)).toHaveLength(CONDITION_HISTORY_MAX)
  })
})

describe('recordCondition', () => {
  it('moves a used value to the front and removes the old duplicate', () => {
    const history = [
      { value: '全新', at: 3 },
      { value: '九成新', at: 2 },
      { value: '有划痕', at: 1 }
    ]
    expect(recordCondition(history, '  九成新 ', 10)).toEqual([
      { value: '九成新', at: 10 },
      { value: '全新', at: 3 },
      { value: '有划痕', at: 1 }
    ])
  })

  it('ignores blank input instead of adding an empty entry', () => {
    const history = [{ value: '全新', at: 1 }]
    expect(recordCondition(history, '   ', 10)).toEqual(history)
  })

  it('evicts the least recently used entry at the 1000 cap', () => {
    const history = Array.from({ length: CONDITION_HISTORY_MAX }, (_, i) => ({
      value: `状态${i}`, at: i
    }))
    const next = recordCondition(history, '新的品相', 9999)
    expect(next).toHaveLength(CONDITION_HISTORY_MAX)
    expect(next[0]).toEqual({ value: '新的品相', at: 9999 })
    expect(next.some(entry => entry.value === `状态${CONDITION_HISTORY_MAX - 1}`)).toBe(false)
  })
})

describe('matchConditionHistory', () => {
  const history = [
    { value: '全新未拆', at: 5 },
    { value: '九成新', at: 4 },
    { value: '近全新', at: 3 },
    { value: '有轻微划痕', at: 2 }
  ]

  it('shows the 10 most recent values when the query is empty', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ value: `状态${i}`, at: 15 - i }))
    expect(matchConditionHistory(many, '')).toHaveLength(10)
    expect(matchConditionHistory(many, '  ')[0]).toBe('状态0')
  })

  it('filters by case-insensitive substring in newest-first order', () => {
    expect(matchConditionHistory(history, '全新')).toEqual(['全新未拆', '近全新'])
    expect(matchConditionHistory(history, 'QUAN')).toEqual([])
    expect(matchConditionHistory(history, '划痕')).toEqual(['有轻微划痕'])
  })

  it('honours a custom limit', () => {
    expect(matchConditionHistory(history, '', 2)).toEqual(['全新未拆', '九成新'])
  })
})

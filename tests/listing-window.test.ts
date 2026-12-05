import { describe, it, expect } from 'vitest'
import {
  computeListingWindow,
  indexToScrollTop,
  LISTING_OVERSCAN,
  LISTING_ROW_STEP
} from '../src/renderer/src/listing-window'

const STEP = LISTING_ROW_STEP
const OVERSCAN = LISTING_OVERSCAN

describe('computeListingWindow', () => {
  it('renders only the visible rows plus overscan', () => {
    const window = computeListingWindow({ scrollTop: 0, viewportHeight: 780, total: 1000 })
    expect(window.start).toBe(0)
    expect(window.end).toBe(10 + OVERSCAN)
    expect(window.padTop).toBe(0)
    expect(window.padBottom).toBe((1000 - (10 + OVERSCAN)) * STEP)
  })

  it('keeps index continuity in the middle and at the end', () => {
    const middle = computeListingWindow({ scrollTop: 500 * STEP, viewportHeight: 780, total: 1000 })
    expect(middle.start).toBe(500 - OVERSCAN)
    expect(middle.end).toBe(510 + OVERSCAN)
    expect(middle.padTop).toBe(middle.start * STEP)
    const end = computeListingWindow({ scrollTop: 999 * STEP, viewportHeight: 780, total: 1000 })
    expect(end.end).toBe(1000)
    expect(end.padBottom).toBe(0)
  })

  it('handles empty lists, small totals and malformed numbers', () => {
    expect(computeListingWindow({ scrollTop: 0, viewportHeight: 780, total: 0 }))
      .toEqual({ start: 0, end: 0, padTop: 0, padBottom: 0 })
    const small = computeListingWindow({ scrollTop: 0, viewportHeight: 780, total: 2 })
    expect(small.end).toBe(2)
    expect(computeListingWindow({ scrollTop: Number.NaN, viewportHeight: -1, total: Number.NaN }))
      .toEqual({ start: 0, end: 0, padTop: 0, padBottom: 0 })
    const weird = computeListingWindow({ scrollTop: -50, viewportHeight: 0, total: 100, overscan: 0 })
    expect(weird.start).toBe(0)
    expect(weird.end).toBe(0)
  })

  it('supports a custom step and never emits an inverted range', () => {
    const window = computeListingWindow({ scrollTop: 100, viewportHeight: 50, total: 10, rowStep: 20, overscan: 0 })
    expect(window.start).toBe(5)
    expect(window.end).toBeGreaterThanOrEqual(window.start)
  })
})

describe('indexToScrollTop', () => {
  it('centres the target index and clamps to reachable scroll', () => {
    expect(indexToScrollTop(0, 780, 1000)).toBe(0)
    expect(indexToScrollTop(500, 780, 1000)).toBe(500 * STEP - (780 - STEP) / 2)
    expect(indexToScrollTop(999, 780, 1000)).toBe(1000 * STEP - 780)
    expect(indexToScrollTop(999, 7800, 1000)).toBe(1000 * STEP - 7800)
  })

  it('handles empty lists and malformed values', () => {
    expect(indexToScrollTop(5, 780, 0)).toBe(0)
    expect(indexToScrollTop(Number.NaN, Number.NaN, Number.NaN)).toBe(0)
  })
})

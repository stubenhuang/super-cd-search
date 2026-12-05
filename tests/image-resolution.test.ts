import { describe, it, expect } from 'vitest'
import { isValidResolution } from '../src/shared/image-resolution'

describe('isValidResolution', () => {
  it('accepts positive integer dimensions', () => {
    expect(isValidResolution({ width: 599, height: 558 })).toBe(true)
    expect(isValidResolution({ width: 1, height: 1 })).toBe(true)
  })

  it('rejects missing, zero, negative, fractional and non-numeric dimensions', () => {
    for (const value of [
      null, undefined, '599×558', 42, {},
      { width: 0, height: 10 }, { width: 10, height: 0 },
      { width: -1, height: 10 }, { width: 10.5, height: 10 },
      { width: '599', height: 558 }, { width: Number.NaN, height: 10 },
      { width: 10 }, { height: 10 }
    ]) {
      expect(isValidResolution(value)).toBe(false)
    }
  })
})

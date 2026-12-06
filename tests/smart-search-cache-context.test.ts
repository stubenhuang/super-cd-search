import { describe, it, expect } from 'vitest'
import { smartSearchCacheContext } from '../src/main/queries/smart-search'

describe('smartSearchCacheContext', () => {
  it('uses only the selected-site signature in canonical order', () => {
    expect(smartSearchCacheContext(['kojima', 'cdjapan'])).toBe('kojima+cdjapan')
    expect(smartSearchCacheContext(['kojima'])).toBe('kojima')
    expect(smartSearchCacheContext([])).toBe('')
  })

  it('does not depend on proxy or cookie state', () => {
    expect(smartSearchCacheContext(['cdjapan'])).toBe('cdjapan')
    expect(smartSearchCacheContext(['cdjapan', 'kojima'])).toBe('cdjapan+kojima')
  })
})

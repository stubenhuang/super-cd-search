import { describe, it, expect } from 'vitest'
import {
  PLATFORMS,
  PLATFORM_LABELS,
  DEFAULT_SEARCH_PLATFORMS,
  IMAGE_PLATFORMS,
  platformLabel
} from '../src/shared/platforms'
import type { Platform } from '../src/shared/types'

describe('DEFAULT_SEARCH_PLATFORMS', () => {
  it('starts with the two free default sources', () => {
    expect(DEFAULT_SEARCH_PLATFORMS).toEqual(['discogs', 'ebay'])
  })

  it('never enables the paid Apify sources by default', () => {
    expect(DEFAULT_SEARCH_PLATFORMS).not.toContain('xianyu')
    expect(DEFAULT_SEARCH_PLATFORMS).not.toContain('taobao')
  })

  it('follows the canonical PLATFORMS order', () => {
    expect(PLATFORMS.filter(p => DEFAULT_SEARCH_PLATFORMS.includes(p))).toEqual(DEFAULT_SEARCH_PLATFORMS)
  })
})

describe('PLATFORMS', () => {
  it('lists every source offered by the search-page picker', () => {
    expect(PLATFORMS).toEqual([
      'discogs', 'ebay', 'smartSearch', 'xianyu', 'taobao'
    ])
  })

  it('keeps the internal smart-search sites out of the platform list', () => {
    expect(PLATFORMS).not.toContain('kojima')
    expect(PLATFORMS).not.toContain('cdjapan')
    expect(PLATFORM_LABELS.smartSearch).toBe('智能搜索')
  })
})

describe('IMAGE_PLATFORMS', () => {
  it('keeps only the Apify-driven image source in phase two, in canonical order', () => {
    expect(IMAGE_PLATFORMS).toEqual(['xianyu'])
    // 淘宝改用本地会话的拍立淘，不再属于 Apify 以图搜物阶段。
    expect(IMAGE_PLATFORMS).not.toContain('taobao')
    expect(PLATFORMS.filter(p => IMAGE_PLATFORMS.includes(p))).toEqual(IMAGE_PLATFORMS)
  })
})

describe('platformLabel', () => {
  it('uses the human-readable label', () => {
    expect(platformLabel('discogs')).toBe(PLATFORM_LABELS.discogs)
    expect(platformLabel('smartSearch')).toBe('智能搜索')
    expect(platformLabel('xianyu')).toBe('闲鱼')
    expect(platformLabel('taobao')).toBe('淘宝')
  })

  it('falls back to the id for an unknown platform', () => {
    expect(platformLabel('retired' as Platform)).toBe('retired')
  })
})

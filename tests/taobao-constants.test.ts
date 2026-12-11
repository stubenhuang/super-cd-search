import { describe, it, expect } from 'vitest'
import {
  TAOBAO_SEARCH_PARTITION,
  TAOBAO_RISK_CHANNEL,
  TAOBAO_CACHE_CONTEXT,
  TAOBAO_MAX_RESULT_ITEMS,
  TAOBAO_CANDIDATE_ITEMS,
  TAOBAO_SEARCH_ARRAY_KEYS,
  TAOBAO_RECOMMEND_ARRAY_KEYS,
  TAOBAO_IMAGE_KEYS,
  TAOBAO_IMAGE_ARRAY_KEYS,
  classifyTaobaoArrayPath,
  taobaoArrayKeyRank,
  TAOBAO_LIMITS,
  TAOBAO_RISK_TIMEOUT_MS,
  TAOBAO_RECOVERY_QUIET_MS,
  TAOBAO_IMAGE_SEARCH_URL,
  TAOBAO_UPLOAD_SELECTORS,
  TAOBAO_CONFIRM_SELECTORS,
  TAOBAO_ITEM_URL_PREFIX,
  TAOBAO_CAPTURE_RULES,
  TAOBAO_ITEM_ARRAY_KEYS,
  TAOBAO_RISK_MARKERS,
  TAOBAO_BLACKLIST_PATTERNS,
  TAOBAO_EDITION_WEIGHTS,
  TAOBAO_PRICE_ANCHOR_RATIO,
  isUsableTaobaoBounds,
  coverSourceRank,
  normalizeTaobaoCoverUrl
} from '../src/shared/taobao-search'

describe('taobao search constants', () => {
  it('pins the partition, IPC channel, cache context and page/URL tables', () => {
    expect(TAOBAO_SEARCH_PARTITION).toBe('persist:taobao-search')
    expect(TAOBAO_RISK_CHANNEL).toBe('taobao:risk')
    expect(TAOBAO_CACHE_CONTEXT).toBe('taobao-pailitao-v3')
    expect(TAOBAO_MAX_RESULT_ITEMS).toBe(5)
    expect(TAOBAO_CANDIDATE_ITEMS).toBe(20)
    expect(TAOBAO_CANDIDATE_ITEMS).toBeGreaterThan(TAOBAO_MAX_RESULT_ITEMS)
    expect(TAOBAO_IMAGE_SEARCH_URL).toBe('https://s.taobao.com/')
    expect(TAOBAO_ITEM_URL_PREFIX).toBe('https://item.taobao.com/item.htm?id=')
    expect([...TAOBAO_UPLOAD_SELECTORS]).toEqual([
      'input[type="file"][accept*="image"]',
      '#image-search-custom-file-input',
      '.imgsearch-upload input[type="file"]',
      '.search-img-upload input[type="file"]',
      'input[type="file"]'
    ])
    expect([...TAOBAO_CONFIRM_SELECTORS]).toContain('.upload-button.upload-button-active')
  })

  it('keeps the wall-clock ceilings and pacing in a consistent order', () => {
    expect(TAOBAO_LIMITS).toEqual({
      imageTimeoutMs: 90_000,
      jobTimeoutMs: 150_000,
      jitterMinMs: 1500,
      jitterMaxMs: 3500
    })
    expect(TAOBAO_RISK_TIMEOUT_MS).toBe(300_000)
    expect(TAOBAO_RECOVERY_QUIET_MS).toBe(1500)
    expect(TAOBAO_LIMITS.jitterMinMs).toBeLessThan(TAOBAO_LIMITS.jitterMaxMs)
    expect(TAOBAO_LIMITS.imageTimeoutMs).toBeLessThan(TAOBAO_LIMITS.jobTimeoutMs)
    expect(TAOBAO_LIMITS.jobTimeoutMs).toBeLessThan(TAOBAO_RISK_TIMEOUT_MS)
  })

  it('exposes one capture rule whose item keys are the array-walk keys', () => {
    expect(TAOBAO_CAPTURE_RULES).toHaveLength(1)
    expect(TAOBAO_CAPTURE_RULES[0].id).toBe('image-recommend')
    expect([...TAOBAO_ITEM_ARRAY_KEYS]).toEqual([...TAOBAO_CAPTURE_RULES[0].itemKeys])
    expect(TAOBAO_ITEM_ARRAY_KEYS).toContain('itemlist')
    expect(TAOBAO_CAPTURE_RULES[0].urlHints).toContain('h5api.m.taobao.com')
    expect(TAOBAO_CAPTURE_RULES[0].apiHints).toContain('mtop.taobao.pailitao')
    expect([...TAOBAO_CAPTURE_RULES[0].resultKeys]).toEqual([...TAOBAO_SEARCH_ARRAY_KEYS])
    expect([...TAOBAO_CAPTURE_RULES[0].avoidKeys]).toEqual([...TAOBAO_RECOMMEND_ARRAY_KEYS])
  })

  it('separates the search-list keys from 推荐 keys and expands image aliases', () => {
    expect(TAOBAO_SEARCH_ARRAY_KEYS).toContain('itemlist')
    expect(TAOBAO_SEARCH_ARRAY_KEYS).toContain('itemsArray')
    expect(TAOBAO_RECOMMEND_ARRAY_KEYS).toContain('recommendList')
    expect(TAOBAO_SEARCH_ARRAY_KEYS.some(key => TAOBAO_RECOMMEND_ARRAY_KEYS.includes(key))).toBe(false)
    for (const key of ['pic_url', 'pictureUrl', 'mainPictureUrl', 'imageUrl']) {
      expect(TAOBAO_IMAGE_KEYS).toContain(key)
    }
    expect(TAOBAO_IMAGE_ARRAY_KEYS).toContain('images')
    expect(classifyTaobaoArrayPath(['data', 'itemlist'])).toBe('search')
    expect(classifyTaobaoArrayPath(['data', 'recommendList'])).toBe('recommend')
    expect(classifyTaobaoArrayPath(['data', 'module'])).toBe('fallback')
    expect(taobaoArrayKeyRank(['data', 'itemlist'])).toBeLessThan(
      taobaoArrayKeyRank(['data', 'searchList'])
    )
  })

  it('lists all risk identifiers, blacklist regexps and positive edition weights', () => {
    expect([...TAOBAO_RISK_MARKERS]).toEqual([
      'FAIL_SYS_USER_VALIDATE',
      'x5secdata',
      'x5sec',
      'RGV587_ERROR',
      '_____tmd_____',
      '滑块',
      'captcha'
    ])
    expect(TAOBAO_BLACKLIST_PATTERNS.every(pattern => pattern instanceof RegExp)).toBe(true)
    for (const word of ['黑胶', 'LP', '12寸', '磁带', '卡带', '海报', '空盒', '亚克力', '周边',
      '数字版', '无损', '百度云', 'MP3', '定金', '补差价', '网盘',
      '图书', '书籍', '画册', '明信片', '原版书']) {
      expect(TAOBAO_BLACKLIST_PATTERNS.some(pattern => pattern.test(word))).toBe(true)
    }
    expect(TAOBAO_EDITION_WEIGHTS).toEqual({
      日版: 4,
      日盤: 3,
      首版: 3,
      OBI: 4,
      侧标: 3,
      帯: 2,
      全新: 2,
      未拆: 2,
      正版: 1,
      现货: 1
    })
    expect(Object.values(TAOBAO_EDITION_WEIGHTS).every(weight => weight > 0)).toBe(true)
    expect(TAOBAO_PRICE_ANCHOR_RATIO).toEqual({ min: 0.25, max: 3.5 })
    expect(TAOBAO_PRICE_ANCHOR_RATIO.min).toBeLessThan(TAOBAO_PRICE_ANCHOR_RATIO.max)
  })
})

describe('isUsableTaobaoBounds', () => {
  const bounds = { x: 0, y: -20, width: 800, height: 600 }

  it('accepts finite values with positive width/height, including negative offsets', () => {
    expect(isUsableTaobaoBounds(bounds)).toBe(true)
    expect(isUsableTaobaoBounds({ ...bounds, note: 'extra' })).toBe(true)
    expect(isUsableTaobaoBounds({ ...bounds, width: 0.5, height: 0.5 })).toBe(true)
  })

  it('rejects non-positive or non-finite dimensions', () => {
    expect(isUsableTaobaoBounds({ ...bounds, width: 0 })).toBe(false)
    expect(isUsableTaobaoBounds({ ...bounds, height: 0 })).toBe(false)
    expect(isUsableTaobaoBounds({ ...bounds, width: -1 })).toBe(false)
    expect(isUsableTaobaoBounds({ ...bounds, x: NaN })).toBe(false)
    expect(isUsableTaobaoBounds({ ...bounds, height: Infinity })).toBe(false)
  })

  it('rejects malformed input without throwing', () => {
    for (const value of [null, undefined, 1, 'bounds', [], true,
      { x: 0, y: 0, width: 10 },
      { x: '0', y: 0, width: 10, height: 10 },
      { x: 0, y: 0, width: 10, height: null }]) {
      expect(isUsableTaobaoBounds(value)).toBe(false)
    }
    expect(bounds).toEqual({ x: 0, y: -20, width: 800, height: 600 })
  })
})

describe('coverSourceRank', () => {
  const cdjapan = 'https://img.cdjapan.co.jp/cover/1.jpg'
  const neowing = 'https://www.neowing.co.jp/cover/2.jpg'
  const hmv = 'https://cdn.hmv.co.jp/cover/3.jpg'
  const tower = 'https://tower.jp/cover/4.jpg'
  const yahoo = 'https://auctions.c.yimg.jp/images/5.jpg'
  const yahooHost = 'https://shopping.yahoo.co.jp/6.jpg'
  const discogs = 'https://img.discogs.com/7.jpg'
  const other = 'https://example.com/8.jpg'

  it('ranks official covers above photo sources: CDJapan > HMV > Tower > Yahoo > Discogs > other', () => {
    expect(coverSourceRank(cdjapan)).toBe(5)
    expect(coverSourceRank(neowing)).toBe(5)
    expect(coverSourceRank(hmv)).toBe(4)
    expect(coverSourceRank(tower)).toBe(3)
    expect(coverSourceRank(yahoo)).toBe(2)
    expect(coverSourceRank(yahooHost)).toBe(2)
    expect(coverSourceRank(discogs)).toBe(1)
    expect(coverSourceRank(other)).toBe(0)
    // eBay image hosts contain "yimg" but are not Yahoo official covers.
    expect(coverSourceRank('https://i.ebayimg.com/images/g/abc/s-l225.jpg')).toBe(0)
    const ranks = [cdjapan, hmv, tower, yahoo, discogs, other].map(coverSourceRank)
    expect([...ranks].sort((a, b) => b - a)).toEqual(ranks)
  })

  it('matches subdomains and is case-insensitive, but rejects lookalike hosts', () => {
    expect(coverSourceRank('https://IMG.CDJAPAN.CO.JP/a.jpg')).toBe(5)
    expect(coverSourceRank('https://images.discogs.com/a.jpg')).toBe(1)
    expect(coverSourceRank('https://notcdjapan.co.jp/a.jpg')).toBe(0)
    expect(coverSourceRank('https://cdjapan.co.jp.example.com/a.jpg')).toBe(0)
  })

  it('returns 0 for unparsable URLs and never throws', () => {
    expect(coverSourceRank('')).toBe(0)
    expect(coverSourceRank('not a url')).toBe(0)
    expect(coverSourceRank('javascript:alert(1)')).toBe(0)
    expect(coverSourceRank(undefined as never)).toBe(0)
  })
})

describe('normalizeTaobaoCoverUrl', () => {
  it('keeps absolute https URLs (including query and port) and normalizes the host', () => {
    expect(normalizeTaobaoCoverUrl('https://IMG.CDJAPAN.CO.JP/pic/1.jpg?v=2')).toBe(
      'https://img.cdjapan.co.jp/pic/1.jpg?v=2'
    )
    expect(normalizeTaobaoCoverUrl('https://example.com:8443/a.jpg')).toBe('https://example.com:8443/a.jpg')
    expect(normalizeTaobaoCoverUrl('  https://example.com/a.jpg  ')).toBe('https://example.com/a.jpg')
  })

  it('completes protocol-relative URLs and upgrades http to https', () => {
    expect(normalizeTaobaoCoverUrl('//img.cdjapan.co.jp/a.jpg')).toBe('https://img.cdjapan.co.jp/a.jpg')
    expect(normalizeTaobaoCoverUrl(' http://img.cdjapan.co.jp/a.jpg ')).toBe('https://img.cdjapan.co.jp/a.jpg')
  })

  it('completes scheme-less CDN hosts but rejects relative paths', () => {
    expect(normalizeTaobaoCoverUrl('img.alicdn.com/imgextra/i1/1.jpg')).toBe(
      'https://img.alicdn.com/imgextra/i1/1.jpg'
    )
    expect(normalizeTaobaoCoverUrl('IMG.Alicdn.COM:8443/a.jpg?v=2')).toBe(
      'https://img.alicdn.com:8443/a.jpg?v=2'
    )
    for (const value of ['pic/1.jpg', '/pic/1.jpg', 'a.b', 'javascript:alert(1)',
      'data:image/png;base64,AAAA', 'ftp://example.com/a.jpg']) {
      expect(normalizeTaobaoCoverUrl(value)).toBeNull()
    }
  })

  it('returns null for unsafe schemes, malformed URLs and non-strings', () => {
    for (const value of ['', '   ', 'javascript:alert(1)', 'data:image/png;base64,AAAA',
      'ftp://example.com/a.jpg', 'not a url', 'https://', 42, null, undefined, {}, ['https://x']]) {
      expect(normalizeTaobaoCoverUrl(value)).toBeNull()
    }
  })
})

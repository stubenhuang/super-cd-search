import { describe, it, expect } from 'vitest'
import {
  TAOBAO_CAPTURE_RULES,
  TAOBAO_ITEM_URL_PREFIX,
  TAOBAO_RISK_MARKERS,
  detectRiskSignal,
  matchCaptureRule,
  type CaptureResponseMeta
} from '../src/shared/taobao-search'
import {
  stripJsonp,
  parsePriceCNY,
  pickItemArrays,
  rankItemArrays,
  firstImageUrl,
  normalizeTaobaoItem,
  describeBodyShape,
  parseTaobaoItems
} from '../src/main/taobao-search/items'
import type { ResponseMeta } from '../src/main/taobao-search/capture'

const meta = (url = 'https://h5api.m.taobao.com/h5/mtop.taobao.pailitao/1.0/'): CaptureResponseMeta => ({
  url,
  status: 200,
  mimeType: 'application/json',
  type: 'XHR'
})

const responseMeta = (): ResponseMeta => ({ ...meta(), requestId: 'req-1', headers: {} })

describe('matchCaptureRule', () => {
  it('matches URL hints first, case-insensitively, even with an empty body', () => {
    expect(matchCaptureRule(meta('https://H5API.M.TAOBAO.COM/h5/x/1.0/?data=x'), '')?.id).toBe('image-recommend')
    for (const hint of TAOBAO_CAPTURE_RULES[0].urlHints) {
      expect(matchCaptureRule(meta(`https://example.com/api?api=${hint}`), '')?.id).toBe('image-recommend')
    }
  })

  it('matches an api hint in the URL or in the body', () => {
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'),
      '{"api":"mtop.taobao.pailitao"}')?.id).toBe('image-recommend')
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'),
      'mtop.relationrecommend.wirelessrecommend.recommend')?.id).toBe('image-recommend')
    expect(matchCaptureRule(meta('https://example.com/?imgsearch=1'), '')?.id).toBe('image-recommend')
  })

  it('tolerates opaque URLs when at least two body markers are present', () => {
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'),
      '{"itemList":[],"resultList":[]}')?.id).toBe('image-recommend')
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'),
      '{"auctions":[],"data":{"itemsArray":[]}}')?.id).toBe('image-recommend')
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'),
      '{"auctions":[]}')).toBeNull()
  })

  it('ignores status/mime/type and returns null for unrelated responses', () => {
    expect(matchCaptureRule({ ...meta('https://opaque.example.com/'), status: 403, mimeType: 'text/html', type: 'Document' },
      '{"api":"mtop.taobao.pailitao","itemId":"123"}')?.id).toBe('image-recommend')
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'), '<html>no results</html>')).toBeNull()
    expect(matchCaptureRule(meta('https://opaque.example.com/data.json'), '')).toBeNull()
  })

  it('does not throw on malformed meta/body values', () => {
    expect(matchCaptureRule({ ...meta(), url: undefined as never }, undefined as never)).toBeNull()
    expect(matchCaptureRule({} as CaptureResponseMeta, null as never)).toBeNull()
  })
})

describe('detectRiskSignal', () => {
  it('gives login domains priority over headers and bodies', () => {
    for (const url of ['https://login.taobao.com/member/login.jhtml',
      'https://LOGIN.M.TAOBAO.COM/login.htm', 'https://login.tmall.com/?x5secdata=1']) {
      expect(detectRiskSignal({
        url,
        headers: { 'x-location': 'x5secdata' },
        body: 'FAIL_SYS_USER_VALIDATE 滑块'
      })).toBe('login')
    }
  })

  it('detects x5sec headers before body markers', () => {
    expect(detectRiskSignal({ url: 'https://s.taobao.com/', headers: { 'X-Location': 'x5secdata=abc' } }))
      .toBe('x5secdata')
    expect(detectRiskSignal({ url: 'https://s.taobao.com/', headers: { 'set-cookie': 'x5sec=1' },
      body: 'FAIL_SYS_USER_VALIDATE' })).toBe('x5secdata')
    expect(detectRiskSignal({ url: 'https://s.taobao.com/', headers: { 'x-foo': 'SAFE' }, body: 'ok' }))
      .toBeNull()
  })

  it('classifies each mtop validate marker as validate', () => {
    for (const marker of ['FAIL_SYS_USER_VALIDATE', 'RGV587_ERROR', '_____tmd_____']) {
      expect(detectRiskSignal({ url: 'https://h5api.m.taobao.com/x', body: `{"ret":["${marker}"]}` }))
        .toBe('validate')
    }
    expect(detectRiskSignal({ url: 'https://s.taobao.com/',
      body: 'FAIL_SYS_USER_VALIDATE x5secdata 滑块' })).toBe('validate')
  })

  it('classifies x5secdata in the body and slider/captcha texts', () => {
    expect(detectRiskSignal({ url: 'https://s.taobao.com/', body: '{"data":{"x5secdata":"abc"}}' }))
      .toBe('x5secdata')
    expect(detectRiskSignal({ url: 'https://s.taobao.com/', body: 'redirect x5sec=abc' }))
      .toBe('x5secdata')
    for (const body of ['请拖动滑块', 'CAPTCHA required', '安全验证']) {
      expect(detectRiskSignal({ url: 'https://s.taobao.com/', body })).toBe('slider')
    }
  })

  it('returns null for a clean response and tolerates missing/odd input', () => {
    expect(detectRiskSignal({ url: 'https://s.taobao.com/' })).toBeNull()
    expect(detectRiskSignal({ url: '', headers: {}, body: '{"itemList":[]}' })).toBeNull()
    expect(detectRiskSignal({ url: undefined as never, headers: undefined, body: undefined })).toBeNull()
    expect(TAOBAO_RISK_MARKERS).toContain('FAIL_SYS_USER_VALIDATE')
    expect(TAOBAO_RISK_MARKERS).toContain('_____tmd_____')
  })
})

describe('stripJsonp', () => {
  it('unwraps mtopjsonp1 and arbitrary callbacks', () => {
    expect(stripJsonp('mtopjsonp1({"data":{"itemlist":[]}})')).toBe('{"data":{"itemlist":[]}}')
    expect(stripJsonp('  cb123([1,2])  ')).toBe('[1,2]')
    expect(stripJsonp('mtopjsonp2({"a":"x)y"})')).toBe('{"a":"x)y"}')
  })

  it('passes plain JSON through unchanged', () => {
    expect(stripJsonp(' {"a":1} ')).toBe('{"a":1}')
    expect(stripJsonp(' [1,2] ')).toBe('[1,2]')
  })

  it('returns empty/unchanged text for empty, malformed and non-string input', () => {
    expect(stripJsonp('')).toBe('')
    expect(stripJsonp('   ')).toBe('')
    expect(stripJsonp('<html>error</html>')).toBe('<html>error</html>')
    expect(stripJsonp('callback(')).toBe('callback(')
    expect(stripJsonp(null as never)).toBe('')
    expect(stripJsonp(42 as never)).toBe('42')
  })
})

describe('parsePriceCNY', () => {
  it('parses yuan symbols, commas, decimals, 万 and ranges (first value wins)', () => {
    expect(parsePriceCNY('¥1,280')).toBe(1280)
    expect(parsePriceCNY('88元')).toBe(88)
    expect(parsePriceCNY('1.2万')).toBe(12_000)
    expect(parsePriceCNY('¥ 1,234.5 元')).toBe(1234.5)
    for (const range of ['88-120', '88~120', '88—120']) expect(parsePriceCNY(range)).toBe(88)
    expect(parsePriceCNY(12.5)).toBe(12.5)
  })

  it('returns null for zero, negative, non-finite and unparsable values', () => {
    for (const value of [0, -1, NaN, Infinity, -Infinity, '¥0', '免费', '', '   ',
      null, undefined, true, {}, ['88'], () => 88]) {
      expect(parsePriceCNY(value)).toBeNull()
    }
  })
})

describe('pickItemArrays', () => {
  const row = (n: number) => ({ title: `CD ${n}`, nid: String(10000000000 + n), price: '88元' })
  const deep = { api: 'mtop.taobao.pailitao', data: { module: { itemlist: [row(1), row(2)] } } }

  it('finds item-shaped arrays through mtop nesting and unknown keys', () => {
    expect(pickItemArrays(deep)).toHaveLength(1)
    expect(pickItemArrays(deep)[0]).toEqual([row(1), row(2)])
    expect(pickItemArrays({ whatever: { nested: [row(3)] } })[0]).toEqual([row(3)])
    expect(pickItemArrays([row(4)])[0]).toEqual([row(4)])
  })

  it('respects the depth bound, de-duplicates the same array and skips non-item arrays', () => {
    expect(pickItemArrays(deep, 2)).toEqual([])
    expect(pickItemArrays(deep, 6)).toHaveLength(1)
    const shared = [row(5)]
    expect(pickItemArrays({ itemlist: shared, data: shared })).toEqual([shared])
    expect(pickItemArrays({ itemlist: [], data: [{ nid: 1 }], title: 'no id' })).toEqual([])
  })

  it('never throws on primitive or cyclic input', () => {
    expect(pickItemArrays(null)).toEqual([])
    expect(pickItemArrays('text')).toEqual([])
    expect(pickItemArrays(42)).toEqual([])
    const cyclic: Record<string, unknown> = { itemlist: [{ title: 'CD', nid: 1 }] }
    cyclic.self = cyclic
    expect(pickItemArrays(cyclic, 3)).toHaveLength(1)
  })
})

describe('rankItemArrays', () => {
  const row = (n: number) => ({ title: `CD ${n}`, nid: String(10000000000 + n), price: '88元' })

  it('classifies arrays by their object-key path without URL/API hints', () => {
    const hits = rankItemArrays({
      data: { itemlist: [row(1)], recommendList: [row(2)], module: [row(3)] }
    })
    expect(hits.map(hit => hit.tier).sort()).toEqual(['fallback', 'recommend', 'search'])
    expect(hits.find(hit => hit.tier === 'search')?.path).toEqual(['data', 'itemlist'])
    expect(hits.find(hit => hit.tier === 'recommend')?.path).toEqual(['data', 'recommendList'])
    expect(hits.find(hit => hit.tier === 'search')?.keyRank).toBe(0)
  })

  it('respects the depth bound, de-duplicates shared arrays and survives cycles', () => {
    const deep = { data: { module: { itemlist: [row(4)] } } }
    expect(rankItemArrays(deep, 2)).toEqual([])
    expect(rankItemArrays(deep)[0].tier).toBe('search')
    const shared = [row(5)]
    expect(rankItemArrays({ itemlist: shared, data: shared })).toHaveLength(1)
    const cyclic: Record<string, unknown> = { recommendList: [row(6)] }
    cyclic.self = cyclic
    expect(rankItemArrays(cyclic, 3)[0].tier).toBe('recommend')
    expect(rankItemArrays(null)).toEqual([])
  })
})

describe('firstImageUrl', () => {
  it('accepts flat aliases, protocol-relative, bare hosts and nested image fields', () => {
    expect(firstImageUrl({ pictureUrl: '//img.alicdn.com/1.jpg' })).toBe('https://img.alicdn.com/1.jpg')
    expect(firstImageUrl({ mainPictureUrl: 'img.alicdn.com/2.jpg' })).toBe('https://img.alicdn.com/2.jpg')
    expect(firstImageUrl({ imageUrl: 'http://img.alicdn.com/3.jpg' })).toBe('https://img.alicdn.com/3.jpg')
    expect(firstImageUrl({ image: { url: '//img.alicdn.com/4.jpg' } })).toBe('https://img.alicdn.com/4.jpg')
    expect(firstImageUrl({ images: [{ url: 'https://img.alicdn.com/5.jpg' }] })).toBe('https://img.alicdn.com/5.jpg')
    expect(firstImageUrl({ imageGallery: ['//img.alicdn.com/6.jpg'] })).toBe('https://img.alicdn.com/6.jpg')
  })

  it('rejects unsafe schemes, relative paths and over-deep nesting', () => {
    for (const value of ['ftp://x.com/a.jpg', 'data:image/png;base64,AAAA', 'pic/1.jpg',
      'javascript:alert(1)', '', 42, null, {}, [[{ url: '//img.alicdn.com/1.jpg' }]]]) {
      expect(firstImageUrl({ image: value })).toBeNull()
    }
    expect(firstImageUrl({})).toBeNull()
  })
})

describe('describeBodyShape', () => {
  it('reports only paths, lengths and first-row keys, including JSONP bodies', () => {
    const body = `mtopjsonp1(${JSON.stringify({
      api: 'mtop.relationrecommend.wirelessrecommend.recommend',
      data: { itemlist: [{ title: 'SECRET TITLE', nid: 123456789012, view_price: '¥1,280' }] }
    })})`
    const shape = describeBodyShape(body)
    expect(shape).toContain('root=api|data')
    expect(shape).toContain('data.itemlist=1:[title|nid|view_price]')
    expect(shape).not.toContain('SECRET TITLE')
    expect(shape).not.toContain('1,280')
    expect(describeBodyShape('<html>error</html>')).toBe('non-json')
  })
})

describe('normalizeTaobaoItem', () => {
  it('normalizes aliases, strips HTML, cleans the id and builds the item URL', () => {
    const item = normalizeTaobaoItem({
      raw_title: '<span class="t">日版</span>  CD',
      nid: 'id:abc-12345678',
      view_price: '¥1,280',
      pic_url: '//img.alicdn.com/1.jpg',
      nick: 'shopA',
      view_sales: '1.2万'
    })
    expect(item).toEqual({
      title: '日版 CD',
      itemId: '12345678',
      priceCNY: 1280,
      picUrl: 'https://img.alicdn.com/1.jpg',
      shopName: 'shopA',
      paidCount: 12_000,
      url: `${TAOBAO_ITEM_URL_PREFIX}12345678`,
      stage: 'image:pailitao',
      editionScore: 0,
      priceMedianCNY: null,
      priceAvgCNY: null,
      anchorCNY: null
    })
  })

  it('tries every field alias and falls through invalid price/pic values', () => {
    expect(normalizeTaobaoItem({ itemTitle: 'A', itemId: '112233445566', priceText: '88元' })?.priceCNY).toBe(88)
    expect(normalizeTaobaoItem({ name: 'A', item_id: 112233445566, viewPrice: 99 })?.priceCNY).toBe(99)
    expect(normalizeTaobaoItem({ title: 'A', id: '112233445566', price: 'none', priceCNY: '1.2万' })?.priceCNY)
      .toBe(12_000)
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', image: 'http://x.com/a.jpg' })?.picUrl)
      .toBe('https://x.com/a.jpg')
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', img: 'ftp://x.com/a.jpg' })?.picUrl)
      .toBeNull()
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', shop: 'store', sold: '300人付款' }))
      .toMatchObject({ shopName: 'store', paidCount: 300 })
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', storeName: 'store2', biz30day: 42 }))
      .toMatchObject({ shopName: 'store2', paidCount: 42 })
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566' }))
      .toMatchObject({ priceCNY: null, picUrl: null, shopName: null, paidCount: null })
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566' }, 'image:pailitao')?.stage)
      .toBe('image:pailitao')
  })

  it('extracts product images from flat aliases, objects and image arrays', () => {
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', pictureUrl: '//img.alicdn.com/1.jpg' })?.picUrl)
      .toBe('https://img.alicdn.com/1.jpg')
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', mainPictureUrl: 'img.alicdn.com/2.jpg' })?.picUrl)
      .toBe('https://img.alicdn.com/2.jpg')
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', image: { url: '//img.alicdn.com/3.jpg' } })?.picUrl)
      .toBe('https://img.alicdn.com/3.jpg')
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', images: [{ url: 'http://img.alicdn.com/4.jpg' }] })?.picUrl)
      .toBe('https://img.alicdn.com/4.jpg')
    expect(normalizeTaobaoItem({ title: 'A', nid: '112233445566', images: ['data:image/png;base64,AAAA'] })?.picUrl)
      .toBeNull()
  })

  it('rejects rows without a usable title or a >= 6 digit id, without throwing', () => {
    for (const value of [null, undefined, 1, 'row', [], {}, { title: 'A' },
      { nid: '123456789' }, { title: '   ', nid: '123456789' }, { title: 'A', nid: '12345' },
      { title: '<b></b>', nid: '123456789' }]) {
      expect(normalizeTaobaoItem(value)).toBeNull()
    }
  })

  it('does not mutate the input row', () => {
    const source = { title: '<b>A</b>', nid: 'a-12345678', price: '88元', pic_url: '//x.com/a.jpg' }
    const snapshot = { ...source }
    normalizeTaobaoItem(source)
    expect(source).toEqual(snapshot)
  })
})

describe('parseTaobaoItems', () => {
  const rows = [
    { raw_title: '<b>日版</b> CD', nid: '12345678901', view_price: '¥1,280', pic_url: '//img.alicdn.com/1.jpg', nick: 'shopA', view_sales: '1.2万' },
    { title: 'Second', itemId: 22345678901, price: '88元', img: 'http://img.alicdn.com/2.jpg', shopName: 'shopB', sold: '300人付款' },
    { raw_title: '日版 CD', nid: '12345678901', price: '5元' }
  ]

  it('parses a JSONP mtop payload with nested item arrays, de-duplicating by itemId', () => {
    const body = `mtopjsonp1(${JSON.stringify({
      api: 'mtop.relationrecommend.wirelessrecommend.recommend',
      data: { itemlist: rows }
    })})`
    const items = parseTaobaoItems(body, responseMeta())
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      title: '日版 CD', itemId: '12345678901', priceCNY: 1280,
      picUrl: 'https://img.alicdn.com/1.jpg', shopName: 'shopA', paidCount: 12_000,
      stage: 'image:pailitao'
    })
    expect(items[1]).toMatchObject({
      title: 'Second', itemId: '22345678901', priceCNY: 88,
      picUrl: 'https://img.alicdn.com/2.jpg', paidCount: 300
    })
  })

  it('accepts plain JSON objects and arrays', () => {
    expect(parseTaobaoItems(JSON.stringify({ itemsArray: [rows[0]] }), responseMeta())).toHaveLength(1)
    expect(parseTaobaoItems(JSON.stringify(rows.slice(0, 2)), responseMeta())).toHaveLength(2)
  })

  it('keeps the search list separate from 猜你喜欢 modules in the same payload', () => {
    const search = Array.from({ length: 3 }, (_, i) => ({
      title: `SEARCH ${i}`, nid: String(20000000000 + i), price: '88元'
    }))
    const recommend = Array.from({ length: 10 }, (_, i) => ({
      title: `RECOMMEND ${i}`, nid: String(30000000000 + i), price: '9元'
    }))
    const items = parseTaobaoItems(JSON.stringify({
      data: { itemlist: search, recommendList: recommend }
    }), responseMeta())
    expect(items.map(item => item.itemId)).toEqual(search.map(row => String(row.nid)))
    expect(items.some(item => item.title.startsWith('RECOMMEND'))).toBe(false)
  })

  it('falls back to unknown and recommendation arrays so a redesign is never empty', () => {
    const row = { title: 'CD', nid: '12345678901', price: '88元' }
    expect(parseTaobaoItems(JSON.stringify({ data: { module: [row] } }), responseMeta())).toHaveLength(1)
    expect(parseTaobaoItems(JSON.stringify({ data: { recommendList: [row] } }), responseMeta())).toHaveLength(1)
  })

  it('caps one response at 60 items', () => {
    const many = Array.from({ length: 70 }, (_, i) => ({
      title: `CD ${i}`, nid: String(10000000000 + i), price: '50元'
    }))
    const items = parseTaobaoItems(JSON.stringify({ data: { itemlist: many } }), responseMeta())
    expect(items).toHaveLength(60)
    expect(items[59].itemId).toBe(String(10000000000 + 59))
  })

  it('returns an empty list for invalid or empty bodies and ignores meta', () => {
    for (const body of ['', '   ', 'not json', 'mtopjsonp1(not json)', 'null', '123', '"text"', '{}']) {
      expect(parseTaobaoItems(body, responseMeta())).toEqual([])
    }
    expect(parseTaobaoItems('{}', { ...responseMeta(), status: 500 })).toEqual([])
  })
})

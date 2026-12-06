import { describe, it, expect } from 'vitest'
import fixture from './fixtures/lens/visual-matches.json'
import {
  isAlicdnImageUrl,
  normalizeLensRows,
  parseTaobaoItemId,
  selectTaobaoCandidates,
  taobaoItemLink
} from '../src/main/apify/lens-rows'

describe('normalizeLensRows', () => {
  it('keeps source / image / position from the real Lens dataset', () => {
    const rows = normalizeLensRows(fixture)
    expect(rows).toHaveLength(50)
    expect(rows[0].image).toMatch(/^https:\/\//)
    const hit = rows.find(row => row.source === 'Taobao - RU.COM')
    expect(hit).toMatchObject({
      position: 21,
      url: 'https://t-b.ru.com/catalog/product/662037619770/',
      image: 'https://img.alicdn.com/bao/uploaded/i4/646138570/O1CN01kx1oE32DB72mbFbDu_!!646138570.jpg',
      price: null,
      cached: false
    })
  })

  it('normalizes protocol-relative and http URLs', () => {
    const rows = normalizeLensRows([{ source: '淘宝', url: '//t-b.ru.com/catalog/product/662037619770/', image: 'http://img.alicdn.com/a.jpg' }])
    expect(rows[0].url).toBe('https://t-b.ru.com/catalog/product/662037619770/')
    expect(rows[0].image).toBe('https://img.alicdn.com/a.jpg')
  })

  it('drops empty / non-object rows and private-network URLs', () => {
    expect(normalizeLensRows([null, 42, undefined, {}, { title: 'kept' }])).toHaveLength(1)
    expect(normalizeLensRows([{ url: 'http://127.0.0.1/x.jpg' }])).toHaveLength(0)
    expect(normalizeLensRows({ results: [{ title: 'wrapped' }] })).toHaveLength(1)
  })
})

describe('parseTaobaoItemId', () => {
  it('reads the measured mirror path and other common shapes', () => {
    expect(parseTaobaoItemId('https://t-b.ru.com/catalog/product/662037619770/')).toBe('662037619770')
    expect(parseTaobaoItemId('https://item.taobao.com/item.htm?id=662037619770')).toBe('662037619770')
    expect(parseTaobaoItemId('https://mirror.example/p/662037619770.html')).toBe('662037619770')
  })

  it('rejects short ids, non-http schemes and private hosts', () => {
    expect(parseTaobaoItemId('https://t-b.ru.com/catalog/product/12345678/')).toBeNull()
    expect(parseTaobaoItemId('ftp://t-b.ru.com/catalog/product/662037619770/')).toBeNull()
    expect(parseTaobaoItemId('http://127.0.0.1/catalog/product/662037619770/')).toBeNull()
    expect(parseTaobaoItemId('not a url')).toBeNull()
  })
})

describe('isAlicdnImageUrl / taobaoItemLink', () => {
  it('only accepts alicdn hosts and builds canonical item links', () => {
    expect(isAlicdnImageUrl('https://img.alicdn.com/bao/x.jpg')).toBe(true)
    expect(isAlicdnImageUrl('https://cbu01.alicdn.com/x.jpg')).toBe(true)
    expect(isAlicdnImageUrl('https://encrypted-tbn0.gstatic.com/x.jpg')).toBe(false)
    expect(isAlicdnImageUrl('https://alicdn.com.evil.example/x.jpg')).toBe(false)
    expect(isAlicdnImageUrl('http://127.0.0.1/x.jpg')).toBe(false)
    expect(taobaoItemLink('662037619770')).toBe('https://item.taobao.com/item.htm?id=662037619770')
  })
})

describe('selectTaobaoCandidates', () => {
  const row = (overrides: Record<string, unknown> = {}) => normalizeLensRows([{
    title: 'Justin Bieber Justice Complete Edition',
    source: 'Taobao - RU.COM',
    url: 'https://t-b.ru.com/catalog/product/662037619770/',
    image: 'https://img.alicdn.com/bao/662037619770.jpg',
    position: 21,
    ...overrides
  }])[0]

  it('finds the real Taobao mirror row among 50 unrelated visual matches', () => {
    const candidates = selectTaobaoCandidates(normalizeLensRows(fixture), 8)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      itemId: '662037619770',
      link: 'https://item.taobao.com/item.htm?id=662037619770',
      imageUrl: 'https://img.alicdn.com/bao/uploaded/i4/646138570/O1CN01kx1oE32DB72mbFbDu_!!646138570.jpg',
      position: 21,
      source: 'Taobao - RU.COM'
    })
  })

  it('requires a Taobao-ish source, an alicdn image and a resolvable id', () => {
    expect(selectTaobaoCandidates([row({ source: 'eBay' })], 8)).toEqual([])
    expect(selectTaobaoCandidates([row({ image: 'https://encrypted-tbn0.gstatic.com/x.jpg' })], 8)).toEqual([])
    expect(selectTaobaoCandidates([row({ url: 'https://t-b.ru.com/catalog/product/abc/' })], 8)).toEqual([])
    for (const source of ['淘宝', 'Tmall 天猫', 'TAOBAO']) {
      expect(selectTaobaoCandidates([row({ source })], 8)).toHaveLength(1)
    }
  })

  it('dedupes by item id, sorts by position and applies the cap', () => {
    const rows = [
      row({ position: 30, url: 'https://t-b.ru.com/catalog/product/111111111111/', image: 'https://img.alicdn.com/b.jpg' }),
      row({ position: 2, url: 'https://t-b.ru.com/catalog/product/111111111111/', image: 'https://img.alicdn.com/b.jpg' }),
      row({ position: 3, url: 'https://t-b.ru.com/catalog/product/222222222222/', image: 'https://img.alicdn.com/c.jpg' })
    ]
    const all = selectTaobaoCandidates(rows, 8)
    expect(all.map(c => c.itemId)).toEqual(['222222222222', '111111111111'])
    expect(all.map(c => c.position)).toEqual([3, 30])
    expect(selectTaobaoCandidates(rows, 1).map(c => c.itemId)).toEqual(['222222222222'])
  })
})

import { describe, it, expect } from 'vitest'
import { parseDirectProductHtml, parseYen } from '../src/main/parser/product-meta'

const CDJAPAN = 'https://www.cdjapan.co.jp/product/MAR-223629'
const NEOWING = 'https://www.neowing.co.jp/product/MAR-223629'

function page(spec: string, head = ''): string {
  return `<html><head><meta property="og:title" content="Don't Count on Us! [Limited Release] / BEAT LOVE ORACLE">
    <meta property="og:image" content="https://img.example.com/cover/MAR-223629.jpg">
    <meta property="og:description" content="Limited 500 copies.">
    <meta name="keywords" content="ドント・カウント・オン・アス!, BEAT LOVE ORACLE, SACD">${head}</head>
    <body><div class="prod-spec">${spec}</div></body></html>`
}

const TABLE = `<table><tr><th>Catalog No.</th><td>MAR-223629</td></tr>
  <tr><th>JAN/ISBN</th><td>4524505348864</td></tr>
  <tr><th>Product Type</th><td>SACD</td></tr>
  <tr><th>Credits</th><td>BEAT LOVE ORACLE</td></tr>
  <tr><th>Release Date</th><td>2022/02/25</td></tr>
  <tr><th>Price</th><td>¥3,300</td></tr></table>`

const NEOSPEC = `<dl><dt>商品番号</dt><dd>MAR-223629</dd>
  <dt>JAN/ISBN</dt><dd>4524505348864</dd>
  <dt>メディア</dt><dd>SACD</dd>
  <dt>アーティスト/キャスト</dt><dd>BEAT LOVE ORACLE</dd>
  <dt>発売日</dt><dd>2022/02/25</dd>
  <dt>販売</dt><dd>ラッツパック・レコード(株)</dd>
  <dt>価格</dt><dd>２，９７０円</dd></dl>`

describe('parseDirectProductHtml', () => {
  it('reads CDJapan meta and the English spec table', () => {
    const record = parseDirectProductHtml(page(TABLE), CDJAPAN)

    expect(record.catalogNumber).toBe('MAR-223629')
    expect(record.jan).toBe('4524505348864')
    expect(record.title).toContain("Don't Count on Us!")
    expect(record.description).toContain('Limited 500 copies')
    expect(record.keywords).toContain('ドント・カウント・オン・アス!')
    expect(record.coverUrl).toBe('https://img.example.com/cover/MAR-223629.jpg')
    expect(record.artist).toBe('BEAT LOVE ORACLE')
    expect(record.format).toBe('SACD')
    expect(record.released).toBe('2022/02/25')
    expect(record.priceYen).toBe(3300)
    expect(record.link).toBe(CDJAPAN)
    expect(record.spec['catalog no.']).toBe('MAR-223629')
  })

  it('reads the Neowing Japanese dl/dt/dd spec and full-width price', () => {
    const record = parseDirectProductHtml(page(NEOSPEC), NEOWING)

    expect(record.catalogNumber).toBe('MAR-223629')
    expect(record.label).toBe('ラッツパック・レコード(株)')
    expect(record.artist).toBe('BEAT LOVE ORACLE')
    expect(record.released).toBe('2022/02/25')
    expect(record.format).toBe('SACD')
    expect(record.priceYen).toBe(2970)
    expect(record.priceText).toBe('2,970円')
  })

  it('returns an empty record when the spec block is missing', () => {
    const record = parseDirectProductHtml('<html><body>Search Tips</body></html>', CDJAPAN)
    expect(record.catalogNumber).toBeNull()
    expect(record.coverUrl).toBeNull()
    expect(record.spec).toEqual({})
    expect(record.link).toBe(CDJAPAN)
  })

  it('rejects unsafe cover URLs', () => {
    const html = page(TABLE).replace('https://img.example.com/cover/MAR-223629.jpg', 'http://127.0.0.1/private.jpg')
    expect(parseDirectProductHtml(html, CDJAPAN).coverUrl).toBeNull()
  })

  it('handles broken markup without throwing', () => {
    const record = parseDirectProductHtml('<html><head><meta property="og:title"', CDJAPAN)
    expect(record.link).toBe(CDJAPAN)
  })
})

describe('parseYen', () => {
  it('reads ¥, 円 and full-width amounts', () => {
    expect(parseYen('¥3,300')).toBe(3300)
    expect(parseYen('２，９７０円')).toBe(2970)
    expect(parseYen('定価 2,343 円')).toBe(2343)
    expect(parseYen('Sold out')).toBeNull()
    expect(parseYen(null)).toBeNull()
  })
})

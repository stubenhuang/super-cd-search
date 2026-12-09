import { describe, it, expect } from 'vitest'
import {
  READER_ALLOWED_HOSTS,
  READER_LINK_PATTERN,
  parseReaderMarkdown,
  readerHostAllowed
} from '../src/main/parser/reader-markdown'

const READER_URL = 'https://r.jina.ai/https://search.yahoo.co.jp/search?p=%224935228143702%22'
const JAN = '4935228143702'

function reader(body: string): string {
  return `Title: "X" - Yahoo! JAPAN 検索\nURL Source: https://search.yahoo.co.jp/search?p=%22X%22\nMarkdown Content:\n${body}`
}

describe('reader host whitelist', () => {
  it('accepts known CD domains and their subdomains only over https', () => {
    expect(readerHostAllowed('tower.jp')).toBe(true)
    expect(readerHostAllowed('www.tower.jp')).toBe(true)
    expect(readerHostAllowed('www.neowing.co.jp')).toBe(true)
    expect(readerHostAllowed('tower.jp.evil.example')).toBe(false)
    expect(readerHostAllowed('facebook.com')).toBe(false)
    expect(readerHostAllowed(null)).toBe(false)
    expect(READER_LINK_PATTERN.test('https://tower.jp/search/foo')).toBe(true)
    expect(READER_LINK_PATTERN.test('https://tower.jp.evil.example/x')).toBe(false)
    expect(READER_LINK_PATTERN.test('http://tower.jp/x')).toBe(false)
    expect(READER_ALLOWED_HOSTS).toContain('books.rakuten.co.jp')
  })
})

describe('parseReaderMarkdown', () => {
  it('extracts whitelisted links, field hits and JAN -> 品番 hints', () => {
    const markdown = reader(`
1. [楽天ブックス：あるアルバム - 4935228143702](https://books.rakuten.co.jp/rb/1234/)
   品番 FAMC-154 JAN 4935228143702 販売元 KADOKAWA 13曲
2. [タワーレコード：規格品番 FAMC-154](https://tower.jp/item/555)
   規格品番 FAMC-154、SKU 4935228143702、発売日 2018/03/21
3. [Facebook の投稿](https://www.facebook.com/anything)
   品番 FAMC-154
4. [無関係な学校](https://example.edu/notice)
   PROT-2351`)
    const result = parseReaderMarkdown(markdown, READER_URL, { catalogNumber: JAN })

    expect(result.blocked).toBe(false)
    expect(result.linkUrls).toEqual([
      'https://books.rakuten.co.jp/rb/1234/',
      'https://tower.jp/item/555'
    ])
    expect(result.imageUrls).toEqual([])
    expect(result.blocks).toHaveLength(4)
    expect(result.blocks[0].fieldHits).toEqual(expect.arrayContaining(['品番', 'JAN', '販売元']))
    expect(result.blocks[0].matchedCatalog).toBe(true)
    expect(result.blocks[0].suggestedCatalog).toBe('FAMC-154')
    expect(result.blocks[1].host).toBe('tower.jp')
    expect(result.blocks[2].host).toBeNull()
    expect(result.blocks[2].suggestedCatalog).toBeNull()
    expect(result.blocks[3].url).toBeNull()
  })

  it('finds the remaining real mappings and keeps text-only snippets', () => {
    const markdown = reader(`
1. [ディスクユニオン](https://diskunion.net/shop/goods/1)
   規格番号 NCS10208 EAN 4988002778355 発売日 2018/11/02
2. [JRE MALL](https://shopping.jreast.co.jp/item/2)
   商品コード ODCP-8 発売日 2014/12/3 定価 2,343 円
3. 型番 MAR-233846 / 発売日 2023/5/25 / ピーター・フェルナンデス / 定価 ¥6,930`)
    const result = parseReaderMarkdown(markdown, READER_URL, { catalogNumber: '4580380270485' })

    expect(result.blocks[0].suggestedCatalog).toBe('NCS10208')
    expect(result.blocks[1].suggestedCatalog).toBe('ODCP-8')
    expect(result.blocks[2].url).toBeNull()
    expect(result.blocks[2].fieldHits).toEqual(expect.arrayContaining(['型番', '発売日', '定価']))
  })

  it('flags Yahoo security-check and Reader error bodies as blocked', () => {
    const security = reader('通常と異なるトラフィックが検出されました。しばらくお待ちください。' + ' x'.repeat(100))
    expect(parseReaderMarkdown(security, READER_URL, { catalogNumber: JAN }).blocked).toBe(true)
    const readerError = reader('Warning: Target URL returned error 429' + ' x'.repeat(100))
    expect(parseReaderMarkdown(readerError, READER_URL, { catalogNumber: JAN }).blocked).toBe(true)
    expect(parseReaderMarkdown(reader(''), READER_URL, { catalogNumber: JAN }).blocked).toBe(true)
  })

  it('accepts a custom host whitelist', () => {
    const markdown = reader('1. [tower](https://tower.jp/item/1)\n   品番 FAMC-154 JAN 4935228143702')
    const result = parseReaderMarkdown(markdown, READER_URL, {
      catalogNumber: JAN,
      allowedHosts: ['diskunion.net']
    })
    expect(result.linkUrls).toEqual([])
    expect(result.blocks[0].host).toBeNull()
  })

  it('never emits private-network or non-https URLs', () => {
    const markdown = reader('1. [private](http://127.0.0.1/x)\n   品番 FAMC-154')
    const result = parseReaderMarkdown(markdown, READER_URL, { catalogNumber: JAN })
    expect(result.linkUrls).toEqual([])
  })
})

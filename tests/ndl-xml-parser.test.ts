import { describe, it, expect } from 'vitest'
import { parseNdlOpenSearch } from '../src/main/parser/ndl-xml'

const PAGE = 'https://ndlsearch.ndl.go.jp/api/opensearch?any=SICC-19060&cnt=10'

function rss(items: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcndl="http://ndl.go.jp/dcndl/terms/">
<channel><title>NDL Search</title>${items}</channel></rss>`
}

function item(identifier: string, extra = ''): string {
  return `<item><title>管弦楽曲集</title><link>https://ndlsearch.ndl.go.jp/books/R100000002-I00001</link>
  <dc:creator>Ravel, Maurice, 1875-1937</dc:creator><dc:publisher>Sony Music Labels</dc:publisher>
  <dc:date>2023</dc:date><dc:identifier>${identifier}</dc:identifier>
  <dcndl:price>3000円</dcndl:price><category>録音資料</category>
  <description>タイトル読み: カンゲンガク キョクシュウ; 責任表示: パーヴォ・ヤルヴィ [指揮]</description>${extra}</item>`
}

describe('parseNdlOpenSearch', () => {
  it('reads namespaced bibliographic fields and matches 発売番号 exactly', () => {
    const result = parseNdlOpenSearch(rss(item('SICC-19060')), PAGE, 'SICC-19060')

    expect(result.blocked).toBe(false)
    expect(result.malformed).toBe(false)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      title: '管弦楽曲集',
      creator: 'Ravel, Maurice, 1875-1937',
      publisher: 'Sony Music Labels',
      date: '2023',
      price: '3000円',
      category: '録音資料',
      matchedIdentifier: 'SICC-19060',
      link: 'https://ndlsearch.ndl.go.jp/books/R100000002-I00001'
    })
    expect(result.items[0].description).toContain('責任表示')
  })

  it('accepts a hyphen-free identifier but rejects near misses', () => {
    const close = parseNdlOpenSearch(rss(item('SICC19060')), PAGE, 'SICC-19060')
    expect(close.items[0].matchedIdentifier).toBe('SICC19060')

    const wrong = parseNdlOpenSearch(rss(item('SICC-190601')), PAGE, 'SICC-19060')
    expect(wrong.items[0].matchedIdentifier).toBeNull()
  })

  it('supports several identifiers in one record and caps items at ten', () => {
    const many = Array.from({ length: 12 }, (_, index) => item(`AVCL-8415${index}`)).join('')
    const result = parseNdlOpenSearch(rss(item('XX') + `<item><dc:identifier>DC-1</dc:identifier><dc:identifier>AVCL-84153</dc:identifier></item>` + many), PAGE, 'AVCL-84153')
    expect(result.items).toHaveLength(10)
    expect(result.items[1].identifiers).toEqual(['DC-1', 'AVCL-84153'])
    expect(result.items[1].matchedIdentifier).toBe('AVCL-84153')
  })

  it('treats an empty but valid RSS as a verified no-match', () => {
    const result = parseNdlOpenSearch(rss(''), PAGE, 'SICC-19060')
    expect(result.items).toEqual([])
    expect(result.blocked).toBe(false)
    expect(result.malformed).toBe(false)
  })

  it('flags NDL 429 / 同時アクセス数の上限 bodies', () => {
    const limited = '<?xml version="1.0"?><error>429 同時アクセス数の上限を超えました</error>'
    expect(parseNdlOpenSearch(limited, PAGE, 'SICC-19060').blocked).toBe(true)
    expect(parseNdlOpenSearch('<html><title>429 Too Many Requests</title></html>', PAGE, 'SICC-19060').blocked).toBe(true)
  })

  it('flags a body with no channel as malformed', () => {
    const result = parseNdlOpenSearch('<html><body>not RSS</body></html>', PAGE, 'SICC-19060')
    expect(result.malformed).toBe(true)
  })
})

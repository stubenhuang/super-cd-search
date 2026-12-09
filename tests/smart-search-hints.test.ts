import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createCatalogHintBus, hintsFromReaderBlocks, type CatalogHint } from '../src/main/queries/catalog-hints'
import { parseReaderMarkdown } from '../src/main/parser/reader-markdown'

const JAN = '4935228143702'
const READER_URL = 'https://r.jina.ai/https://search.yahoo.co.jp/search?p=%224935228143702%22'

function reader(body: string): string {
  return `URL Source: https://search.yahoo.co.jp/search\nMarkdown Content:\n${body}`
}

const hint = (catalogNumber: string, confidence = 0.85): CatalogHint => ({
  catalogNumber, jan: JAN, source: 'yahooJina', domain: 'tower.jp', confidence
})

describe('createCatalogHintBus', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('returns an existing hint immediately and de-duplicates by comparable catalog', () => {
    const bus = createCatalogHintBus({ expectsPublisher: true })
    bus.publish(hint('FAMC-154'))
    bus.publish(hint('FAMC154'))

    expect(bus.hints()).toHaveLength(1)
    expect(bus.waitForHint(new AbortController().signal, 5000)).resolves.toEqual(hint('FAMC-154'))
  })

  it('waits for a publisher and keeps the highest-confidence variant', async () => {
    const bus = createCatalogHintBus({ expectsPublisher: true })
    const promise = bus.waitForHint(new AbortController().signal, 3000)
    await vi.advanceTimersByTimeAsync(200)
    bus.publish(hint('FAMC-154', 0.8))
    await vi.advanceTimersByTimeAsync(200)
    expect(await promise).toMatchObject({ catalogNumber: 'FAMC-154', confidence: 0.8 })
  })

  it('never waits when no publisher is selected', async () => {
    const bus = createCatalogHintBus({ expectsPublisher: false })
    expect(await bus.waitForHint(new AbortController().signal, 3000)).toBeNull()
  })

  it('times out and propagates abort', async () => {
    const bus = createCatalogHintBus({ expectsPublisher: true })
    const timeout = bus.waitForHint(new AbortController().signal, 200)
    await vi.advanceTimersByTimeAsync(300)
    expect(await timeout).toBeNull()

    const controller = new AbortController()
    const cancelled = bus.waitForHint(controller.signal, 5000)
    const assertion = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(100)
    controller.abort()
    await assertion
  })
})

describe('hintsFromReaderBlocks', () => {
  it('maps the three real JAN -> 品番 cases from the research', () => {
    const markdown = reader(`
1. [楽天ブックス](https://books.rakuten.co.jp/rb/1)
   品番 FAMC-154 JAN 4935228143702 販売元 KADOKAWA 13曲
2. [タワーレコード](https://tower.jp/item/1)
   規格品番 FAMC-154、SKU 4935228143702、発売日 2018/03/21`)
    const result = parseReaderMarkdown(markdown, READER_URL, { catalogNumber: JAN })
    const hints = hintsFromReaderBlocks(result, JAN)

    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({ catalogNumber: 'FAMC-154', jan: JAN, domain: 'tower.jp' })
    expect(hints[0].confidence).toBeGreaterThanOrEqual(0.75)

    const other = parseReaderMarkdown(reader(`
1. [diskunion](https://diskunion.net/shop/1)
   規格番号 NCS10208 JAN 4580380270485 発売日 2018/11/02
2. [JRE MALL](https://shopping.jreast.co.jp/item/1)
   商品コード ODCP-8 JAN 4580380270485 発売日 2014/12/3 定価 2,343 円`), READER_URL, { catalogNumber: '4580380270485' })
    expect(hintsFromReaderBlocks(other, '4580380270485').map(item => item.catalogNumber))
      .toEqual(expect.arrayContaining(['NCS10208', 'ODCP-8']))
  })

  it('rejects noise, social domains and non-JAN inputs', () => {
    const noise = parseReaderMarkdown(reader(`
1. [学校](https://example.edu/x)
   PROT-2351 の告知 品番 FAMC-154
2. [Facebook](https://www.facebook.com/post)
   KKC-2516 品番 FAMC-154 JAN 4935228143702`), READER_URL, { catalogNumber: JAN })
    expect(hintsFromReaderBlocks(noise, JAN)).toEqual([])

    const good = parseReaderMarkdown(reader(`1. [tower](https://tower.jp/item/1)
   品番 FAMC-154 JAN 4935228143702 発売日 2018/03/21`), READER_URL, { catalogNumber: JAN })
    expect(hintsFromReaderBlocks(good, 'MAR-223629')).toEqual([])
  })
})

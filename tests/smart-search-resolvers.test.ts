import { describe, it, expect, vi, beforeEach } from 'vitest'
import { runSiteResolver } from '../src/main/queries/smart-search-resolver'
import { createCatalogHintBus } from '../src/main/queries/catalog-hints'
import { resolveDirectProduct } from '../src/main/queries/resolvers/direct-product'
import { DIRECT_PRODUCT_CONFIGS, SMART_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/smart-search-sources'
import { DEFAULT_SMART_SEARCH_TIMEOUT_MS } from '../src/shared/smart-search'

const { mockFetchHttpText, mockFetchPageHtml } = vi.hoisted(() => ({
  mockFetchHttpText: vi.fn(),
  mockFetchPageHtml: vi.fn()
}))

vi.mock('../src/main/network/http-text', () => ({ fetchHttpText: mockFetchHttpText }))
vi.mock('../src/main/browser/fetch-html', () => ({ fetchPageHtml: mockFetchPageHtml }))

function productHtml(catalogNumber: string, japanese = false): string {
  const spec = japanese
    ? `<dl><dt>商品番号</dt><dd>${catalogNumber}</dd><dt>JAN/ISBN</dt><dd>4524505348864</dd>
       <dt>発売日</dt><dd>2022/02/25</dd><dt>販売</dt><dd>ラッツパック・レコード(株)</dd>
       <dt>価格</dt><dd>２，９７０円</dd><dt>メディア</dt><dd>SACD</dd></dl>`
    : `<table><tr><th>Catalog No.</th><td>${catalogNumber}</td></tr>
       <tr><th>JAN/ISBN</th><td>4524505348864</td></tr>
       <tr><th>Release Date</th><td>2022/02/25</td></tr>
       <tr><th>Price</th><td>¥3,300</td></tr></table>`
  return `<html><head><meta property="og:title" content="Don't Count on Us! / BEAT LOVE ORACLE">
    <meta property="og:image" content="https://img.example.com/cover.jpg"></head>
    <body><div class="prod-spec">${spec}</div></body></html>`
}

const RSS = `<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcndl="http://ndl.go.jp/dcndl/terms/"><channel>
  <item><title>管弦楽曲集</title><link>https://ndlsearch.ndl.go.jp/books/R1</link>
  <dc:creator>Ravel, Maurice</dc:creator><dc:publisher>Sony Music Labels</dc:publisher>
  <dc:date>2023</dc:date><dc:identifier>SICC-19060</dc:identifier><dcndl:price>3000円</dcndl:price></item>
  </channel></rss>`

const READER_MD = `URL Source: https://search.yahoo.co.jp/search\nMarkdown Content:
1. [タワーレコード TWSA-1137](https://tower.jp/item/1)
   品番：TWSA-1137 オリジナルリリース：1982年11月21日 レーベル：Tower to the People/Columbia
2. [Mikiki TWSA-1137](https://mikiki.tokyo.jp/1)
   品番 TWSA-1137 発売日 1982/11/21 価格 ¥3,600`

function respondByUrl(responses: Record<string, { status?: number; text: string }>) {
  mockFetchHttpText.mockImplementation(async (url: string) => {
    const hit = Object.entries(responses).find(([fragment]) => url.includes(fragment))
    return { text: hit?.[1].text ?? '', status: hit?.[1].status ?? 200, finalUrl: url }
  })
}

const deadlineAt = () => Date.now() + DEFAULT_SMART_SEARCH_TIMEOUT_MS

beforeEach(() => {
  vi.clearAllMocks()
})

describe('direct product resolver', () => {
  it('returns a verified CDJapan/Neowing card through the shared extraction whitelist', async () => {
    respondByUrl({ '/product/MAR-223629': { text: productHtml('MAR-223629', true) } })
    const extraction = await runSiteResolver({
      site: 'neowing', catalogNumber: 'MAR-223629',
      signal: new AbortController().signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })

    expect(extraction.found).toBe(true)
    expect(extraction.confidence).toBe(0.95)
    expect(extraction.name).toContain("Don't Count on Us!")
    expect(extraction.link).toBe('https://www.neowing.co.jp/product/MAR-223629')
    expect(extraction.coverUrl).toBe('https://img.example.com/cover.jpg')
    expect(extraction.priceMin).toBe(2970)
    expect(extraction.details?.label).toBe('ラッツパック・レコード(株)')
    expect(extraction.details?.released).toBe('2022/02/25')
    expect(mockFetchPageHtml).not.toHaveBeenCalled()
  })

  it('treats 404 and a mismatched Catalog No. as a verified no-match', async () => {
    respondByUrl({ '/product/X-1': { status: 404, text: 'not found' } })
    const options = {
      config: DIRECT_PRODUCT_CONFIGS.neowing, site: 'neowing' as const,
      catalogNumber: 'X-1', signal: new AbortController().signal,
      deadlineAt: deadlineAt(), hintBus: createCatalogHintBus({ expectsPublisher: false })
    }
    expect((await resolveDirectProduct(options)).found).toBe(false)

    respondByUrl({ '/product/MAR-223629': { text: productHtml('WRONG-1') } })
    expect((await resolveDirectProduct({ ...options, catalogNumber: 'MAR-223629' })).found).toBe(false)
  })

  it('throws on a blocked page instead of caching a bogus no-match', async () => {
    respondByUrl({ '/product/MAR-223629': { text: 'local_rate_limited' } })
    await expect(runSiteResolver({
      site: 'neowing', catalogNumber: 'MAR-223629',
      signal: new AbortController().signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })).rejects.toThrow(/product page returned 200/)
  })

  it('never appends a 13-digit JAN to a /product/ URL', async () => {
    mockFetchHttpText.mockResolvedValue({ text: '', status: 404, finalUrl: '' })
    const extraction = await resolveDirectProduct({
      config: DIRECT_PRODUCT_CONFIGS.cdjapan, site: 'cdjapan',
      catalogNumber: '4935228143702', signal: new AbortController().signal,
      deadlineAt: deadlineAt(), hintBus: createCatalogHintBus({ expectsPublisher: false })
    })
    expect(extraction.found).toBe(false)
    expect(mockFetchHttpText).not.toHaveBeenCalled()
  })

  it('feeds a Yahoo 品番 hint back into A1 with a lower confidence', async () => {
    respondByUrl({ '/product/FAMC-154': { text: productHtml('FAMC-154') } })
    const bus = createCatalogHintBus({ expectsPublisher: true })
    bus.publish({ catalogNumber: 'FAMC-154', jan: '4935228143702', source: 'yahooJina', domain: 'tower.jp', confidence: 0.85 })

    const extraction = await resolveDirectProduct({
      config: DIRECT_PRODUCT_CONFIGS.cdjapan, site: 'cdjapan',
      catalogNumber: '4935228143702', signal: new AbortController().signal,
      deadlineAt: deadlineAt(), hintBus: bus
    })

    expect(extraction.found).toBe(true)
    expect(extraction.confidence).toBeCloseTo(0.865, 3)
    expect(extraction.link).toBe('https://www.cdjapan.co.jp/product/FAMC-154')
  })
})

describe('reader resolver', () => {
  it('builds a whitelisted snippet card and publishes JAN hints', async () => {
    respondByUrl({ 'r.jina.ai': { text: READER_MD } })
    const bus = createCatalogHintBus({ expectsPublisher: true })
    const extraction = await runSiteResolver({
      site: 'yahooJina', catalogNumber: 'TWSA-1137',
      signal: new AbortController().signal, deadlineAt: deadlineAt(), hintBus: bus
    })

    expect(extraction.found).toBe(true)
    expect(extraction.confidence).toBe(0.8)
    expect(extraction.link).toMatch(/^https:\/\/(tower\.jp|mikiki\.tokyo\.jp)\//)
    expect(extraction.priceText).toBe('¥3600')
    expect(extraction.details?.released).toBe('1982/11/21')
    expect(mockFetchPageHtml).not.toHaveBeenCalled()
  })

  it('publishes hints even when the reader card itself is a no-match', async () => {
    respondByUrl({ 'r.jina.ai': { text: `URL Source: https://search.yahoo.co.jp/search\nMarkdown Content:
1. [楽天](https://books.rakuten.co.jp/rb/1)
   品番 FAMC-154 JAN 4935228143702 商品の詳細は各ショップのページでご確認ください。検索結果の表示には時間がかかる場合があります。` } })
    const bus = createCatalogHintBus({ expectsPublisher: true })
    const extraction = await runSiteResolver({
      site: 'yahooJina', catalogNumber: '4935228143702',
      signal: new AbortController().signal, deadlineAt: deadlineAt(), hintBus: bus
    })
    expect(extraction.found).toBe(false)
    expect(bus.hints().map(item => item.catalogNumber)).toEqual(['FAMC-154'])
  })

  it('throws on a Yahoo security-check body', async () => {
    respondByUrl({ 'r.jina.ai': { text: '通常と異なるトラフィック'.repeat(20) } })
    await expect(runSiteResolver({
      site: 'yahooJina', catalogNumber: 'TWSA-1137',
      signal: new AbortController().signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })).rejects.toThrow(/blocked|returned 200/)
  })

  it('rejects a non-whitelisted link from becoming the card link', async () => {
    respondByUrl({ 'r.jina.ai': { text: `URL Source: x\nMarkdown Content:
1. [学校 TWSA-1137](https://example.edu/notice)
   品番 TWSA-1137 発売日 1982/11/21 価格 ¥3,600` } })
    const result = await runSiteResolver({
      site: 'yahooJina', catalogNumber: 'TWSA-1137',
      signal: new AbortController().signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })
    expect(result.link).toBeNull()
    expect(result.confidence).toBe(0.72)
  })
})

describe('NDL resolver', () => {
  it('returns authoritative metadata without a cover or live price', async () => {
    respondByUrl({ opensearch: { text: RSS } })
    const extraction = await runSiteResolver({
      site: 'ndl', catalogNumber: 'SICC-19060',
      signal: new AbortController().signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })

    expect(extraction.found).toBe(true)
    expect(extraction.confidence).toBe(0.92)
    expect(extraction.name).toBe('管弦楽曲集')
    expect(extraction.artist).toBe('Ravel, Maurice')
    expect(extraction.link).toBe('https://ndlsearch.ndl.go.jp/books/R1')
    expect(extraction.priceText).toBe('3000円 (定価)')
    expect(extraction.priceMin).toBeNull()
    expect(extraction.coverUrl).toBeNull()
    expect(extraction.details?.label).toBe('Sony Music Labels')
  })

  it('returns a no-match for an unrelated identifier and throws on malformed XML', async () => {
    respondByUrl({ opensearch: { text: RSS } })
    const base = {
      site: 'ndl' as const, signal: new AbortController().signal,
      deadlineAt: deadlineAt(), hintBus: createCatalogHintBus({ expectsPublisher: false })
    }
    expect((await runSiteResolver({ ...base, catalogNumber: 'AVCL-84153' })).found).toBe(false)

    respondByUrl({ opensearch: { text: '<html>not RSS</html>' } })
    await expect(runSiteResolver({ ...base, catalogNumber: 'SICC-19060' }))
      .rejects.toThrow(/invalid RSS body/)
  })

  it('flags a 429 body as an uncached error', async () => {
    respondByUrl({ opensearch: { status: 429, text: '429 同時アクセス数の上限' } })
    await expect(runSiteResolver({
      site: 'ndl', catalogNumber: 'SICC-19060',
      signal: new AbortController().signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })).rejects.toThrow(/opensearch returned 429/)
  })
})

describe('resolver deadline', () => {
  it('uses the caller signal as the only deadline', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    mockFetchHttpText.mockImplementation((_url: string, options: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          const error = new Error('Aborted')
          error.name = 'AbortError'
          reject(error)
        }, { once: true })
      }))
    const promise = runSiteResolver({
      site: 'ndl', catalogNumber: 'SICC-19060',
      signal: controller.signal, deadlineAt: deadlineAt(),
      hintBus: createCatalogHintBus({ expectsPublisher: false })
    })
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(100)
    expect(mockFetchHttpText).toHaveBeenCalledWith(
      expect.any(String), expect.objectContaining({ signal: controller.signal })
    )
    controller.abort()
    await assertion
    vi.useRealTimers()
  })

  it('does not layer per-source timeouts on top of the channel deadline', () => {
    for (const config of Object.values(SMART_SEARCH_SOURCE_CONFIGS)) {
      expect(config).not.toHaveProperty('timeoutMs')
      expect(config.throttle).not.toHaveProperty('timeoutMs')
    }
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { session } from 'electron'

// Real chain: resolver -> fetchHttpText -> throttledFetch -> proxyFetch -> ses.fetch.
// Only Electron's session fetch is stubbed; no app, settings file or browser.
const fetchMock = session.fromPartition('app-proxy', { cache: false }).fetch as unknown as ReturnType<typeof vi.fn>

const RSS = (identifier: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcndl="http://ndl.go.jp/dcndl/terms/"><channel>
<item><title>ANYTIME FUSION!2</title><link>https://ndlsearch.ndl.go.jp/books/R1</link>
<dc:creator>Jimmy Wispa</dc:creator><dc:publisher>Nippon Columbia</dc:publisher>
<dc:date>2018</dc:date><dc:identifier>${identifier}</dc:identifier><dcndl:price>3000円</dcndl:price></item></channel></rss>`

const limited = () => new Response('429 同時アクセス数の上限を超えました', { status: 429 })

/** Fresh module instances so the fake clock never meets a stale throttle queue. */
async function freshResolver() {
  vi.resetModules()
  const { runSiteResolver } = await import('../src/main/queries/smart-search-resolver')
  const { createCatalogHintBus } = await import('../src/main/queries/catalog-hints')
  const { getThrottleStatus } = await import('../src/main/throttle')
  return {
    getThrottleStatus,
    resolve(catalogNumber: string, signal: AbortSignal) {
      return runSiteResolver({
        site: 'ndl', catalogNumber, signal,
        deadlineAt: Date.now() + 30_000,
        hintBus: createCatalogHintBus({ expectsPublisher: false })
      })
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('NDL 429 recovery', () => {
  it('waits out the shared host cooldown and still returns the bibliographic card', async () => {
    const { resolve, getThrottleStatus } = await freshResolver()
    fetchMock
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(new Response(RSS('NCS-10146'), { status: 200 }))

    const controller = new AbortController()
    const promise = resolve('NCS-10146', controller.signal)
    await vi.advanceTimersByTimeAsync(30_000)

    const extraction = await promise
    expect(extraction.found).toBe(true)
    expect(extraction.name).toBe('ANYTIME FUSION!2')
    expect(extraction.link).toBe('https://ndlsearch.ndl.go.jp/books/R1')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(
      Array(4).fill('https://ndlsearch.ndl.go.jp/api/opensearch?any=NCS-10146&cnt=10')
    )
    expect(getThrottleStatus().domains['ndlsearch.ndl.go.jp']).toMatchObject({
      pendingRequests: 0, active: false, backoffAttempt: null, nextBackoffDelay: null
    })
  })

  it('holds the next catalog in the queue instead of hammering a limited host', async () => {
    const { resolve } = await freshResolver()
    let inFlight = 0
    let maxInFlight = 0
    fetchMock.mockImplementation(async (url: string) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      // Simulate network latency so any overlapping request is observable.
      await new Promise(done => setTimeout(done, 50))
      inFlight--
      const call = fetchMock.mock.calls.length
      return call <= 2
        ? limited()
        : new Response(RSS(String(url).match(/any=([^&]+)/)?.[1] ?? ''), { status: 200 })
    })

    const first = resolve('NCS-10146', new AbortController().signal)
    const second = resolve('SICC-19060', new AbortController().signal)
    await vi.advanceTimersByTimeAsync(30_000)

    expect((await first).found).toBe(true)
    expect((await second).found).toBe(true)
    expect(maxInFlight).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})

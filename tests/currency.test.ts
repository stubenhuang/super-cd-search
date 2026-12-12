import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { session } from 'electron'

// The currency module fetches through the app's proxy session, so tests drive
// the same in-memory session stub that throttle/proxy-session tests use.
const fetchMock = session.fromPartition('app-proxy', { cache: false }).fetch as unknown as ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function loadCurrency() {
  return await import('../src/main/currency')
}

function mockRatesFetch() {
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify([
      { date: '2026-12-12', base: 'USD', quote: 'JPY', rate: 150 },
      { date: '2026-12-12', base: 'USD', quote: 'EUR', rate: 0.92 },
      { date: '2026-12-12', base: 'USD', quote: 'GBP', rate: 0.79 },
      { date: '2026-12-12', base: 'USD', quote: 'CNY', rate: 7.2 }
    ]), {
      status: 200
    })
  )
  return fetchMock
}

describe('currency', () => {
  it('convertToUSD returns amount unchanged for USD', async () => {
    const { convertToUSD } = await loadCurrency()
    expect(await convertToUSD(42.5, 'USD')).toBe(42.5)
  })

  it('fetches rates from the Frankfurter v2 endpoint through the proxy session', async () => {
    const ratesFetch = mockRatesFetch()
    const { convertToUSD } = await loadCurrency()
    await convertToUSD(100, 'JPY')
    expect(ratesFetch.mock.calls[0][0]).toBe('https://api.frankfurter.dev/v2/rates?base=USD&quotes=JPY,EUR,GBP,CNY')
    expect(ratesFetch.mock.calls[0][1].signal).toBeDefined()
  })

  it('convertToUSD converts using fetched exchange rates', async () => {
    mockRatesFetch()
    const { convertToUSD } = await loadCurrency()
    // 1000 JPY / 150 = 6.666... -> 6.67
    expect(await convertToUSD(1000, 'JPY')).toBe(6.67)
    expect(await convertToUSD(10, 'EUR')).toBe(10.87)
  })

  it('convertToUSD returns null when the fetch fails', async () => {
    fetchMock.mockRejectedValue(new Error('network down'))
    const { convertToUSD } = await loadCurrency()
    expect(await convertToUSD(100, 'JPY')).toBeNull()
  })

  it('convertToUSD returns null for non-ok responses and malformed rate payloads', async () => {
    fetchMock.mockResolvedValue(new Response('bad', { status: 500 }))
    const first = await loadCurrency()
    expect(await first.convertToUSD(100, 'JPY')).toBeNull()

    // A v1-shaped object must be rejected by the v2 array parser.
    vi.resetModules()
    fetchMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }))
    const second = await loadCurrency()
    expect(await second.convertToUSD(100, 'JPY')).toBeNull()
  })

  it('returns null for an empty v2 rates array', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }))
    const { convertToUSD } = await loadCurrency()
    expect(await convertToUSD(100, 'JPY')).toBeNull()
  })

  it.each([
    ['missing quote', [{ quote: 'JPY', rate: 150 }, { quote: 'EUR', rate: 0.92 }, { quote: 'CNY', rate: 7.2 }]],
    ['zero rate', [{ quote: 'JPY', rate: 150 }, { quote: 'EUR', rate: 0.92 }, { quote: 'GBP', rate: 0 }, { quote: 'CNY', rate: 7.2 }]],
    ['non-numeric rate', [{ quote: 'JPY', rate: 150 }, { quote: 'EUR', rate: 0.92 }, { quote: 'GBP', rate: 'x' }, { quote: 'CNY', rate: 7.2 }]],
    ['non-object row', ['bad', { quote: 'JPY', rate: 150 }]]
  ])('returns null for %s in v2 payload', async (_label, rows) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(rows), { status: 200 }))
    const { convertToUSDWithFallback } = await loadCurrency()
    // A malformed payload must fall back to the static table, not cache NaN/Infinity.
    expect(await convertToUSDWithFallback(1000, 'JPY')).toBe(6.7)
  })

  it('does not retry the API immediately after a failed fetch', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'))
    const { convertToUSD } = await loadCurrency()
    expect(await convertToUSD(100, 'JPY')).toBeNull()
    expect(await convertToUSD(200, 'JPY')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('convertToUSDWithFallback uses API rates when available', async () => {
    mockRatesFetch()
    const { convertToUSDWithFallback } = await loadCurrency()
    expect(await convertToUSDWithFallback(1000, 'JPY')).toBe(6.67)
  })

  it('convertToUSDWithFallback falls back to static rates when the API fails', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    const { convertToUSDWithFallback } = await loadCurrency()
    // Fallback JPY rate is 0.0067
    expect(await convertToUSDWithFallback(1000, 'JPY')).toBe(6.7)
    expect(await convertToUSDWithFallback(10, 'EUR')).toBe(10.8)
  })

  it('convertToUSDWithFallback passes USD through without hitting the API', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    const { convertToUSDWithFallback } = await loadCurrency()
    expect(await convertToUSDWithFallback(5, 'USD')).toBe(5)
  })

  it('convertToUSDWithFallback returns the original amount for unknown currencies', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    const { convertToUSDWithFallback } = await loadCurrency()
    expect(await convertToUSDWithFallback(7, 'GBP' as never)).toBe(8.89)
    expect(await convertToUSDWithFallback(7, 'ZZZ' as never)).toBe(7)
  })

  it('caches exchange rates within the cache window', async () => {
    const ratesFetch = mockRatesFetch()
    const { convertToUSD } = await loadCurrency()
    await convertToUSD(100, 'JPY')
    await convertToUSD(100, 'JPY')
    expect(ratesFetch).toHaveBeenCalledTimes(1)
  })

  it('dedupes concurrent rate fetches into a single request', async () => {
    const ratesFetch = mockRatesFetch()
    const { convertToUSD } = await loadCurrency()
    await Promise.all([
      convertToUSD(100, 'JPY'),
      convertToUSD(10, 'EUR'),
      convertToUSD(1, 'GBP')
    ])
    expect(ratesFetch).toHaveBeenCalledTimes(1)
  })

  it('getUsdToDisplayRate returns 1 for USD without fetching', async () => {
    const { getUsdToDisplayRate } = await loadCurrency()
    expect(await getUsdToDisplayRate('USD')).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('getUsdToDisplayRate converts USD to CNY using fetched rates', async () => {
    mockRatesFetch() // v2 CNY rate = 7.2 (1 USD -> 7.2 CNY) -> cnyToUsd = 1/7.2 -> usdToCny = 7.2
    const { getUsdToDisplayRate } = await loadCurrency()
    expect(await getUsdToDisplayRate('CNY')).toBeCloseTo(7.2, 5)
  })

  it('getUsdToDisplayRate falls back to static rates when the API fails', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    const { getUsdToDisplayRate } = await loadCurrency()
    // FALLBACK_RATES.CNY = 0.14 -> usdToCny = 1/0.14
    expect(await getUsdToDisplayRate('CNY')).toBeCloseTo(1 / 0.14, 5)
  })
})

describe('convertFromUSD', () => {
  it('returns the amount unchanged for USD without fetching', async () => {
    const { convertFromUSD } = await loadCurrency()
    expect(await convertFromUSD(42.5, 'USD')).toBe(42.5)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('inverts the fetched rate and rounds to 2 decimals', async () => {
    mockRatesFetch() // v2 USD->foreign rates: JPY 150, EUR 0.92, GBP 0.79, CNY 7.2; module inverts
    const { convertFromUSD } = await loadCurrency()
    // rates.JPY = 1/150, so 15 / (1/150) = 2250
    expect(await convertFromUSD(15, 'JPY')).toBe(2250)
    // rates.CNY = 1/7.2, so 10 * 7.2 = 72
    expect(await convertFromUSD(10, 'CNY')).toBe(72)
    // rates.GBP = 1/0.79, so 10 * 0.79 = 7.9
    expect(await convertFromUSD(10, 'GBP')).toBe(7.9)
    // 1.37 * 7.2 = 9.864 -> 9.86
    expect(await convertFromUSD(1.37, 'CNY')).toBe(9.86)
  })

  it('uses the static fallback table when the rate API fails', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    const { convertFromUSD } = await loadCurrency()
    // FALLBACK_RATES: CNY 0.14, JPY 0.0067
    expect(await convertFromUSD(10, 'CNY')).toBe(71.43)
    expect(await convertFromUSD(1, 'JPY')).toBe(149.25)
    expect(await convertFromUSD(10.8, 'EUR')).toBe(10)
  })

  it('uses the static fallback table for a non-ok rate response', async () => {
    fetchMock.mockResolvedValue(new Response('bad', { status: 500 }))
    const { convertFromUSD } = await loadCurrency()
    expect(await convertFromUSD(10, 'CNY')).toBe(71.43)
  })

  it('returns the original amount for an unknown currency', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    const first = await loadCurrency()
    expect(await first.convertFromUSD(7, 'ZZZ' as never)).toBe(7)

    vi.resetModules()
    mockRatesFetch()
    const second = await loadCurrency()
    expect(await second.convertFromUSD(7, 'ZZZ' as never)).toBe(7)
  })
})

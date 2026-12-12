import { errorMessage } from '../../shared/utils'
import type { DisplayCurrency } from '../../shared/types'
import { logger } from '../logger'
import { proxyFetch } from '../network/proxy-session'

interface ExchangeRates {
  JPY: number
  EUR: number
  GBP: number
  CNY: number
  updatedAt: number
}

let cachedRates: ExchangeRates | null = null
const CACHE_DURATION = 60 * 60 * 1000 // 1 hour
const RATE_API = 'https://api.frankfurter.dev/v2/rates?base=USD&quotes=JPY,EUR,GBP,CNY'
/**
 * Cold starts through the app's SOCKS session can take a few seconds longer
 * than a direct request. The fetch is non-blocking for query-critical paths,
 * so a slightly longer budget avoids a spurious timeout on every startup.
 */
const RATE_FETCH_TIMEOUT_MS = 10_000
/** One failed fetch must not make every price conversion retry the API. */
const FAILURE_COOLDOWN_MS = 30_000
let lastFailedAt = 0

/** v2 returns an array of { date, base, quote, rate } rows; rate = 1 USD -> X foreign. */
function parseV2Rates(data: unknown): Omit<ExchangeRates, 'updatedAt'> | null {
  if (!Array.isArray(data)) return null
  const usdToForeign = new Map<string, number>()
  for (const entry of data as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return null
    const { quote, rate } = entry as Record<string, unknown>
    if (typeof quote !== 'string' || typeof rate !== 'number') return null
    if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(1 / rate)) return null
    usdToForeign.set(quote, rate)
  }

  const jpy = usdToForeign.get('JPY')
  const eur = usdToForeign.get('EUR')
  const gbp = usdToForeign.get('GBP')
  const cny = usdToForeign.get('CNY')
  if (jpy === undefined || eur === undefined || gbp === undefined || cny === undefined) return null

  return {
    JPY: 1 / jpy, // JPY to USD
    EUR: 1 / eur, // EUR to USD
    GBP: 1 / gbp, // GBP to USD
    CNY: 1 / cny // CNY to USD
  }
}

async function fetchExchangeRates(): Promise<ExchangeRates | null> {
  try {
    // Use free API that doesn't require key. Go through the shared proxy
    // session: a plain Node fetch would ignore the app's SOCKS setting and
    // time out on networks that require the proxy.
    logger.debug('currency', 'fetching exchange rates')
    const response = await proxyFetch(RATE_API, {
      signal: AbortSignal.timeout(RATE_FETCH_TIMEOUT_MS)
    })
    if (!response.ok) {
      logger.warn('currency', 'exchange rate API returned non-ok', { status: response.status })
      return null
    }

    const data: unknown = await response.json()
    const rates = parseV2Rates(data)
    if (!rates) return null

    logger.debug('currency', 'exchange rates fetched', { jpyToUsd: rates.JPY, cnyToUsd: rates.CNY })
    return { ...rates, updatedAt: Date.now() }
  } catch (err) {
    logger.warn('currency', 'failed to fetch exchange rates, using fallback', { error: errorMessage(err) })
    return null
  }
}

let ratesPromise: Promise<ExchangeRates | null> | null = null

async function getExchangeRates(): Promise<ExchangeRates | null> {
  if (cachedRates && Date.now() - cachedRates.updatedAt < CACHE_DURATION) {
    return cachedRates
  }
  if (Date.now() - lastFailedAt < FAILURE_COOLDOWN_MS) return null

  // Dedupe concurrent callers: several prices in the same batch are converted
  // at once, and without this each would fire its own network request.
  if (!ratesPromise) {
    ratesPromise = fetchExchangeRates()
      .then((rates) => {
        cachedRates = rates
        lastFailedAt = rates ? 0 : Date.now()
        return rates
      })
      .finally(() => {
        ratesPromise = null
      })
  }

  return ratesPromise
}

/** Kick off a non-blocking rate fetch at startup so the first conversion is instant. */
export function prewarmExchangeRates(): void {
  void getExchangeRates()
}

export type Currency = 'JPY' | 'EUR' | 'GBP' | 'CNY' | 'USD'

export async function convertToUSD(amount: number, fromCurrency: Currency): Promise<number | null> {
  if (fromCurrency === 'USD') return amount

  const rates = await getExchangeRates()
  if (!rates) return null

  const rate = rates[fromCurrency]
  if (!rate) return null

  return Math.round(amount * rate * 100) / 100 // Round to 2 decimal places
}

/**
 * Convert a USD amount into another currency — the inverse of `convertToUSD`.
 * Search results are stored in USD, so prefill for a marketplace that prices in
 * CNY/EUR/… needs this direction. Never rejects: it falls back to the static
 * table when the rate API is unavailable.
 */
export async function convertFromUSD(amount: number, to: Currency): Promise<number> {
  if (to === 'USD') return amount

  const rates = await getExchangeRates()
  const rateToUsd = rates?.[to] ?? FALLBACK_RATES[to]
  if (!rateToUsd) return amount

  return Math.round((amount / rateToUsd) * 100) / 100
}

// Fallback rates (approximate, used when API fails)
const FALLBACK_RATES: ExchangeRates = {
  JPY: 0.0067,
  EUR: 1.08,
  GBP: 1.27,
  CNY: 0.14,
  updatedAt: Date.now()
}

/**
 * Query-critical path: use a fresh cached rate when available, but never wait
 * more than `waitMs` for the rate API. The app prewarms rates at startup, so in
 * practice this is an instant cache read; a slow exchange rate API must not eat
 * into the 智能搜索 deadline.
 */
async function getExchangeRatesWithin(waitMs: number): Promise<ExchangeRates | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const capped = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), waitMs) })
  try {
    return await Promise.race([getExchangeRates(), capped])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function convertToUSDWithFallback(amount: number, fromCurrency: Currency): Promise<number> {
  if (fromCurrency === 'USD') return amount
  const rates = await getExchangeRatesWithin(300)
  const rate = rates?.[fromCurrency] ?? FALLBACK_RATES[fromCurrency]
  if (!rate) return amount
  logger.debug('currency', 'using exchange rate', {
    amount, fromCurrency, source: rates ? 'api' : 'fallback'
  })
  return Math.round(amount * rate * 100) / 100
}

/**
 * Return the multiplier that converts 1 USD into the target display currency.
 * ExchangeRates stores "1 foreign unit -> USD", so USD -> foreign is its
 * reciprocal. Falls back to static rates when the API is unavailable, so this
 * never rejects and never returns null.
 */
export async function getUsdToDisplayRate(target: DisplayCurrency): Promise<number> {
  if (target === 'USD') return 1

  // The renderer awaits this in a non-blocking effect, so a cold proxy session
  // can finish the fetch and hand back a live rate instead of the static table.
  const rates = await getExchangeRates()
  const cnyToUsd = rates?.CNY ?? FALLBACK_RATES.CNY
  return 1 / cnyToUsd
}

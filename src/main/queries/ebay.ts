import { errorMessage } from '../../shared/utils'
import { getSetting } from '../settings'
import { throttledFetch } from '../throttle'
import { throwIfAborted } from '../browser/abort'
import { convertToUSDWithFallback, type Currency } from '../currency'
import type { QueryResult, CDDetails } from './types'
import { notFound, withRawItems } from './types'
import { runPlatformQuery } from './runner'
import { logger } from '../logger'

const EBAY_API_URL = 'https://api.ebay.com'

// Light throttle for token-authenticated API calls.
const API_THROTTLE = { minDelay: 300, maxDelay: 800 }

let accessToken: string | null = null
let tokenExpiry: number = 0

const itemDetailsCache = new Map<string, { details: CDDetails; fetchedAt: number }>()
const ITEM_CACHE_TTL = 24 * 60 * 60 * 1000 // 1 day

/** Clear the in-memory item-detail cache (used by "clear search cache"). */
export function clearItemDetailsCache(): void {
  itemDetailsCache.clear()
}

async function getEbayAccessToken(signal?: AbortSignal): Promise<string | null> {
  if (accessToken && Date.now() < tokenExpiry) {
    return accessToken
  }

  const clientId = getSetting('ebayClientId')
  const clientSecret = getSetting('ebayClientSecret')

  if (!clientId || !clientSecret) {
    return null
  }

  try {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    const response = await throttledFetch(
      'api.ebay.com',
      `${EBAY_API_URL}/identity/v1/oauth2/token`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${credentials}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope',
        ...(signal ? { signal } : {})
      },
      API_THROTTLE
    )

    if (!response.ok) {
      return null
    }

    const data = await response.json()
    accessToken = data.access_token
    tokenExpiry = Date.now() + (data.expires_in - 60) * 1000
    return accessToken
  } catch {
    throwIfAborted(signal)
    return null
  }
}

async function queryEbayApi(catalogNumber: string, signal?: AbortSignal): Promise<QueryResult> {
  const token = await getEbayAccessToken(signal)
  if (!token) {
    throw new Error('No eBay API credentials')
  }

  const url = `${EBAY_API_URL}/buy/browse/v1/item_summary/search?q=${encodeURIComponent(catalogNumber)}&limit=5`

  const response = await throttledFetch('api.ebay.com', url, {
    headers: {
      'Authorization': `Bearer ${token}`
    },
    ...(signal ? { signal } : {})
  }, API_THROTTLE)

  if (!response.ok) {
    throw new Error(`eBay API returned ${response.status}`)
  }

  const data = await response.json()
  const items = data.itemSummaries as Array<{
    title: string
    price?: { value: string; currency: string }
    image?: { imageUrl: string }
    itemWebUrl?: string
  }> | undefined

  if (!items || items.length === 0) {
    return notFound('ebay')
  }

  const first = items[0]

  // Convert prices and fetch item details concurrently.
  const [prices, details] = await Promise.all([
    Promise.all(
      items
        .filter(i => i.price && parseFloat(i.price.value) > 0)
        .map(async i => {
          const amount = parseFloat(i.price!.value)
          const currency = i.price!.currency as Currency
          return await convertToUSDWithFallback(amount, currency)
        })
    ),
    first.itemWebUrl ? getEbayItemDetails(first.itemWebUrl, token, signal) : Promise.resolve(undefined)
  ])

  return withRawItems({
    platform: 'ebay',
    name: first.title,
    artist: null,
    priceMin: prices.length > 0 ? Math.min(...prices) : null,
    priceMax: prices.length > 0 ? Math.max(...prices) : null,
    coverUrl: first.image?.imageUrl || null,
    link: first.itemWebUrl || null,
    status: 'found',
    details
  }, items.map(item => ({
    title: item.title,
    imageUrl: item.image?.imageUrl ?? null,
    itemWebUrl: item.itemWebUrl ?? null,
    priceValue: item.price?.value ?? null,
    priceCurrency: item.price?.currency ?? null
  })))
}

async function getEbayItemDetails(itemWebUrl: string, token: string, signal?: AbortSignal): Promise<CDDetails> {
  const details: CDDetails = { label: null, format: null, country: null, released: null, genre: null }

  try {
    // Extract item ID from URL (e.g., /itm/123456789 or /itm/123456789?...)
    const itemIdMatch = itemWebUrl.match(/\/itm\/(\d+)/)
    if (!itemIdMatch) return details

    const itemId = itemIdMatch[1]
    const cached = itemDetailsCache.get(itemId)
    if (cached && Date.now() - cached.fetchedAt < ITEM_CACHE_TTL) {
      return cached.details
    }

    const url = `${EBAY_API_URL}/buy/browse/v1/item/${itemId}`

    const response = await throttledFetch('api.ebay.com', url, {
      headers: {
        'Authorization': `Bearer ${token}`
      },
      ...(signal ? { signal } : {})
    }, API_THROTTLE)

    if (!response.ok) return details

    const data = await response.json()
    const localizedAspects = data.localizedAspects as Array<{
      name: string
      value: string
    }> | undefined

    if (localizedAspects) {
      for (const aspect of localizedAspects) {
        const nameLower = aspect.name.toLowerCase()
        if (nameLower.includes('format') || nameLower.includes('type')) {
          details.format = aspect.value
        } else if (nameLower.includes('label') || nameLower.includes('record label')) {
          details.label = aspect.value
        } else if (nameLower.includes('release') || nameLower.includes('year')) {
          details.released = aspect.value
        } else if (nameLower.includes('genre') || nameLower.includes('style')) {
          details.genre = aspect.value
        } else if (nameLower.includes('country') || nameLower.includes('region')) {
          details.country = aspect.value
        }
      }
    }

    itemDetailsCache.set(itemId, { details: { ...details }, fetchedAt: Date.now() })
    if (itemDetailsCache.size > 500) {
      const oldest = itemDetailsCache.keys().next().value
      if (oldest !== undefined) itemDetailsCache.delete(oldest)
    }
  } catch (err) {
    throwIfAborted(signal)
    logger.warn('queries.ebay', 'failed to get item details', { itemWebUrl, error: errorMessage(err) })
  }

  return details
}

/**
 * The official Browse API is the only eBay source. Missing credentials or an
 * API failure becomes an (uncached) error result via runPlatformQuery — the
 * search-source gate normally keeps such a query from being scheduled at all.
 */
export function queryEbay(catalogNumber: string, signal?: AbortSignal): Promise<QueryResult> {
  return runPlatformQuery(catalogNumber, signal, {
    platform: 'ebay',
    tag: 'queries.ebay',
    cacheContext: 'api',
    run: (runSignal) => queryEbayApi(catalogNumber, runSignal)
  })
}

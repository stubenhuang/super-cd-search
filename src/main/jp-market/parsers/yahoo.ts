import * as cheerio from 'cheerio'
import type { ProductItem } from '../types'

/** Shape of the Next.js SSR listing items we consume. */
interface YahooListingItem {
  auctionId?: string
  title?: string
  price?: number | string | null
  buyNowPrice?: number | string | null
  bidCount?: number | null
  imageUrl?: string | null
  endTime?: string | null
  startTime?: string | null
  seller?: { displayName?: string; userId?: string } | null
  itemCondition?: string | null
  category?: { name?: string } | null
  isFixedPrice?: boolean | null
  watchCount?: number | null
}

interface YahooNextData {
  props?: {
    pageProps?: {
      initialState?: {
        search?: {
          items?: {
            listing?: { items?: YahooListingItem[]; totalResultsAvailable?: number | string | null }
          }
        }
      }
    }
  }
}

export interface YahooParseResult {
  items: ProductItem[]
  totalResults: number | null
}

/** Extract `__NEXT_DATA__` from the page; throws when the site shape changed. */
export function extractNextData(html: string): unknown {
  const $ = cheerio.load(html)
  const raw = $('#__NEXT_DATA__').html()
  if (!raw) throw new Error('页面中找不到 #__NEXT_DATA__，站点结构可能已改变')
  return JSON.parse(raw) as unknown
}

/**
 * Pure: parse one Yahoo Auctions search page (ongoing or closed) into the
 * normalized item shape. Both pages are server-rendered, no JS needed.
 */
export function parseYahooHtml(
  html: string,
  source: 'yahoo' | 'yahoo_closed',
  limit = 50
): YahooParseResult {
  const data = extractNextData(html) as YahooNextData
  const listing = data.props?.pageProps?.initialState?.search?.items?.listing
  if (!listing || !Array.isArray(listing.items)) {
    throw new Error('__NEXT_DATA__ 中没有 search.items.listing.items')
  }
  const items = listing.items.slice(0, limit).map((raw): ProductItem => {
    const id = raw.auctionId ?? ''
    return {
      source,
      id,
      title: raw.title?.trim() ?? '',
      price: toNumber(raw.price),
      currency: 'JPY',
      url: `https://auctions.yahoo.co.jp/jp/auction/${id}`,
      imageUrl: raw.imageUrl ?? null,
      condition: raw.itemCondition ?? null,
      seller: raw.seller?.displayName ?? raw.seller?.userId ?? null,
      bidCount: toNumber(raw.bidCount),
      buyNowPrice: toNumber(raw.buyNowPrice),
      endTime: raw.endTime ?? null,
      status: source === 'yahoo_closed' ? 'CLOSED' : 'OPEN',
      extra: {
        category: raw.category?.name ?? null,
        isFixedPrice: raw.isFixedPrice ?? null,
        watchCount: raw.watchCount ?? null,
        startTime: raw.startTime ?? null
      }
    }
  })
  return { items, totalResults: toNumber(listing.totalResultsAvailable) }
}

function toNumber(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** Utility for tests: keep only `__NEXT_DATA__` from a full HTML fixture. */
export function nextDataFixture(html: string): string {
  return JSON.stringify(extractNextData(html))
}

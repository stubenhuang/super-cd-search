import { buildCDTitleText, formatCDDetailText } from './details'
import type { ArchivedListing } from './listing'
import { platformLabel } from './platforms'
import type { DisplayCurrency, QueryResult } from './types'

export interface ListingCopyContext {
  item: ArchivedListing
  currency: DisplayCurrency
  /** USD -> CNY rate; null means CNY falls back to USD. */
  rate: number | null
}

/** USD-normalized prices, formatted for either display currency. */
export function formatListingPrice(
  min: number | null,
  max: number | null,
  currency: DisplayCurrency,
  rate: number | null
): string {
  const single = (usd: number): string => {
    if (currency === 'CNY' && rate !== null && Number.isFinite(rate)) {
      return `¥${(usd * rate).toFixed(2)}`
    }
    return `$${usd.toFixed(2)}`
  }
  const validMin = typeof min === 'number' && Number.isFinite(min) ? min : null
  const validMax = typeof max === 'number' && Number.isFinite(max) ? max : null
  if (validMin === null && validMax === null) return '—'
  if (validMin === null || validMax === null) return single((validMin ?? validMax) as number)
  if (validMin === validMax) return single(validMin)
  return `${single(validMin)} - ${single(validMax)}`
}

export interface ListingPriceLine {
  platform: string
  label: string
  text: string
  priceMin: number | null
  priceMax: number | null
}

/**
 * Legacy per-platform price lines. The 上架 drawer now shows the two manual
 * reference prices instead, but this stays exported for other consumers/tests.
 */
export function buildListingPriceLines(results: readonly QueryResult[], currency: DisplayCurrency, rate: number | null): ListingPriceLine[] {
  const lines: ListingPriceLine[] = []
  for (const result of results) {
    if (result.status !== 'found') continue
    const min = typeof result.priceMin === 'number' && Number.isFinite(result.priceMin) ? result.priceMin : null
    const max = typeof result.priceMax === 'number' && Number.isFinite(result.priceMax) ? result.priceMax : null
    if (min === null && max === null) continue
    lines.push({
      platform: result.platform,
      label: platformLabel(result.platform),
      text: formatListingPrice(min, max, currency, rate),
      priceMin: min,
      priceMax: max
    })
  }
  return lines
}

/**
 * Marketplace title for the 上架页「复制标题」 button: `歌手名 专辑名 专辑`.
 * The suffix is deliberately local to this copy action — `formatCDDetailText`
 * (复制详情 / 入库弹窗 / 飞书 detail 列) keeps the bare title as its first
 * line. An empty title stays empty instead of copying a lone "专辑".
 */
export function buildListingTitleText(item: ArchivedListing): string {
  const title = buildCDTitleText(item.name, item.artist)
  return title ? `${title} 专辑` : ''
}

/** All distinct cover URLs available for this listing. */
export function buildListingImageUrls(item: ArchivedListing): string[] {
  const urls = new Set<string>()
  for (const url of [item.coverUrl, ...item.results.map(result => result.coverUrl)]) {
    if (typeof url !== 'string') continue
    const trimmed = url.trim()
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) urls.add(trimmed)
  }
  return [...urls]
}

/**
 * Detail-only description: prices are deliberately excluded so the text can be
 * pasted into a marketplace form without exposing our reference price table.
 * The marketplace title leads as its own line, followed by 品相 / 编号 (the
 * buyer-facing label for the 库存位置 column) from the Feishu columns; the
 * shared format also inserts `DETAIL_TEXT_STOCK_NOTE` between 发行时间 and 编号,
 * with a blank line on each side. Missing attributes show a dash.
 */
export function buildListingDetailText(context: ListingCopyContext): string {
  const { item } = context
  return formatCDDetailText({
    catalogNumber: item.catalogNumber,
    name: item.name,
    artist: item.artist,
    details: item.details,
    condition: item.condition,
    stockLocation: item.stockLocation
  })
}

export type ListingReferencePriceKey = 'domestic' | 'international'

export interface ListingReferencePrice {
  key: ListingReferencePriceKey
  label: string
  value: number | null
  /** Formatted value; `—` when the Feishu cell is empty. */
  text: string
}

export const LISTING_PRICE_LABELS: Record<ListingReferencePriceKey, string> = {
  domestic: '国内价格',
  international: '国际价格'
}

/** Manual prices from the 入库 dialog, displayed as two fixed rows. */
export function formatReferencePrice(value: number | null, currency: 'CNY' | 'USD'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return currency === 'CNY' ? `¥${value.toFixed(2)}` : `$${value.toFixed(2)}`
}

export function buildListingReferencePrices(
  item: Pick<ArchivedListing, 'priceCNY' | 'priceUSD'>
): ListingReferencePrice[] {
  return [
    {
      key: 'domestic',
      label: LISTING_PRICE_LABELS.domestic,
      value: item.priceCNY,
      text: formatReferencePrice(item.priceCNY, 'CNY')
    },
    {
      key: 'international',
      label: LISTING_PRICE_LABELS.international,
      value: item.priceUSD,
      text: formatReferencePrice(item.priceUSD, 'USD')
    }
  ]
}

/** Two-line copy text; `暂无价格` when both manual prices are missing. */
export function buildListingReferencePriceText(
  item: Pick<ArchivedListing, 'priceCNY' | 'priceUSD'>
): string {
  const prices = buildListingReferencePrices(item)
  if (prices.every(price => price.value === null)) return '暂无价格'
  return prices.map(price => `${price.label}: ${price.text}`).join('\n')
}

/** Price-only copy: 国内价格 / 国际价格, one per line. */
export function buildListingPriceText(context: ListingCopyContext): string {
  return buildListingReferencePriceText(context.item)
}

/** Rows in the 上架 drawer that copy their bare value when clicked. */
export type ListingCopyValueKey = 'domestic' | 'international' | 'stockLocation'

/**
 * Value for a clickable drawer row, or null when the cell is empty (the row
 * shows a dash and must not put `—` on the clipboard). Prices are copied as
 * bare two-decimal numbers without the ¥ / $ prefix, while the rows themselves
 * still display the currency symbol; 库存位置 is trimmed so whitespace-only
 * cells count as empty too.
 */
export function buildListingCopyValue(
  item: Pick<ArchivedListing, 'priceCNY' | 'priceUSD' | 'stockLocation'>,
  key: ListingCopyValueKey
): string | null {
  if (key === 'stockLocation') {
    const trimmed = typeof item.stockLocation === 'string' ? item.stockLocation.trim() : ''
    return trimmed || null
  }
  const value = key === 'domestic' ? item.priceCNY : item.priceUSD
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // Marketplace price fields take digits only. `toFixed(2)` preserves the
  // precision shown on the row while dropping the currency symbol.
  return value.toFixed(2)
}

import { formatCDDetailText } from './details'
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

/** One line per platform that returned a usable price, in QueryResult order. */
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

/** Short title suitable for a marketplace title input. */
export function buildListingTitleText(item: ArchivedListing): string {
  const parts = [item.catalogNumber.trim()]
  if (item.name && item.name.trim()) parts.push(item.name.trim())
  if (item.artist && item.artist.trim()) parts.push(item.artist.trim())
  return parts.join(' ')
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

/** Multi-line description: detail fields, then the price table. */
export function buildListingDetailText(context: ListingCopyContext): string {
  const { item, currency, rate } = context
  const sections: string[] = []
  sections.push(formatCDDetailText({
    catalogNumber: item.catalogNumber,
    name: item.name,
    artist: item.artist,
    details: item.details
  }))
  const lines = buildListingPriceLines(item.results, currency, rate)
  if (lines.length > 0) {
    sections.push(`参考价格（${currency}）\n${lines.map(line => `${line.label}: ${line.text}`).join('\n')}`)
  }
  return sections.filter(section => section.length > 0).join('\n\n')
}

/** Price-only copy, so a single price can be pasted without the description. */
export function buildListingPriceText(context: ListingCopyContext): string {
  const lines = buildListingPriceLines(context.item.results, context.currency, context.rate)
  if (lines.length === 0) return '暂无价格'
  return lines.map(line => `${line.label}: ${line.text}`).join('\n')
}

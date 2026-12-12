import type { QueryResult, RawItem } from '../../shared/types'
import {
  TAOBAO_BLACKLIST_PATTERNS,
  TAOBAO_EDITION_WEIGHTS,
  TAOBAO_CANDIDATE_ITEMS,
  TAOBAO_MAX_RESULT_ITEMS,
  TAOBAO_PRICE_ANCHOR_RATIO
} from '../../shared/taobao-search'
import { comparableCatalogNumber, containsCatalogToken, isJanCode } from '../../shared/catalog'
import { normalizeTaobaoListPageUrl } from '../../shared/search-page-urls'
import { convertToUSDWithFallback, getUsdToDisplayRate } from '../currency'
import { notFound, withRawItems } from '../queries/types'
import type { TaobaoSearchContext } from './context'
import type { TaobaoItem } from './items'

export interface EditionContext {
  catalogNumber: string
  identityTokens?: readonly string[]
}

/** Distinctive album-name words actually present in a 拍立淘 title. */
export function identityScore(item: TaobaoItem, ctx: EditionContext): number {
  const tokens = ctx.identityTokens ?? []
  if (tokens.length === 0) return 0
  const title = item.title.toLowerCase()
  const hits = tokens.reduce((sum, token) => sum + (title.includes(token.toLowerCase()) ? 1 : 0), 0)
  return Math.min(15, hits * 5)
}

export interface PriceStats {
  min: number | null
  max: number | null
  median: number | null
  avg: number | null
  count: number
}

export function isBlacklisted(title: string): boolean {
  return TAOBAO_BLACKLIST_PATTERNS.some(pattern => pattern.test(title))
}

/** Same-cover results with a catalog number, JAN, 日版 / OBI / 首版 rank higher. */
export function editionScore(item: TaobaoItem, ctx: EditionContext): number {
  let score = 0
  const title = item.title
  for (const [word, weight] of Object.entries(TAOBAO_EDITION_WEIGHTS)) {
    if (word === 'OBI' ? /OBI/i.test(title) : title.includes(word)) score += weight
  }
  const catalog = String(ctx.catalogNumber ?? '').trim()
  if (catalog && isJanCode(catalog)) {
    if (title.includes(catalog)) score += 6
  } else if (catalog) {
    if (containsCatalogToken(title, catalog)) score += 6
    const compact = comparableCatalogNumber(catalog)
    if (compact && comparableCatalogNumber(title).includes(compact)) score += 4
  }
  return score + identityScore(item, ctx)
}

/**
 * Drop carrier/引流 words and, unless `preserveOrder` is set, order by edition
 * confidence then price. The result-detail table wants the 拍立淘 list order,
 * so it passes `true`: scoring still happens, only the sort is skipped.
 */
export function rankAndFilter(
  items: readonly TaobaoItem[],
  ctx: EditionContext,
  preserveOrder = false
): TaobaoItem[] {
  const seen = new Set<string>()
  const ranked: TaobaoItem[] = []
  for (const item of items) {
    if (seen.has(item.itemId) || isBlacklisted(item.title)) continue
    seen.add(item.itemId)
    ranked.push({ ...item, editionScore: editionScore(item, ctx) })
  }
  if (!preserveOrder) {
    ranked.sort((a, b) =>
      b.editionScore - a.editionScore ||
      (a.priceCNY ?? Infinity) - (b.priceCNY ?? Infinity)
    )
  }
  return ranked
}

/** IQR band used when the international anchor is unavailable. */
function iqrBand(prices: readonly number[]): { min: number; max: number } | null {
  if (prices.length < 4) return null
  const sorted = [...prices].sort((a, b) => a - b)
  const q = (p: number) => sorted[Math.floor((sorted.length - 1) * p)]
  const q1 = q(0.25)
  const q3 = q(0.75)
  const iqr = q3 - q1
  if (iqr <= 0) return null
  return { min: Math.max(0, q1 - 1.5 * iqr), max: q3 + 1.5 * iqr }
}

/** Remove ¥5 引流链接 and other prices far from the international CNY anchor. */
export function rejectOutlierPrices(items: readonly TaobaoItem[], anchorCNY: number | null): TaobaoItem[] {
  const prices = items.map(item => item.priceCNY).filter((v): v is number => v !== null && v > 0)
  const band = anchorCNY && anchorCNY > 0
    ? { min: anchorCNY * TAOBAO_PRICE_ANCHOR_RATIO.min, max: anchorCNY * TAOBAO_PRICE_ANCHOR_RATIO.max }
    : iqrBand(prices)
  if (!band) return [...items]
  return items.filter(item => item.priceCNY === null ||
    (item.priceCNY >= band.min && item.priceCNY <= band.max))
}

export function priceStatsCNY(items: readonly TaobaoItem[]): PriceStats {
  const prices = items.map(item => item.priceCNY).filter((v): v is number => v !== null && v > 0)
  if (prices.length === 0) return { min: null, max: null, median: null, avg: null, count: 0 }
  const sorted = [...prices].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median,
    avg: prices.reduce((sum, value) => sum + value, 0) / prices.length,
    count: prices.length
  }
}

/** Flat, JSON/cache/Feishu-safe rows; `priceCNY` drives 国内价格 suggestions. */
export function itemsToRawItems(
  items: readonly TaobaoItem[],
  stats: PriceStats,
  anchorCNY: number | null,
  usdPerCny: number
): RawItem[] {
  return items.map(item => ({
    title: item.title,
    itemId: item.itemId,
    priceCNY: item.priceCNY,
    priceUSD: item.priceCNY === null ? null : Number((item.priceCNY * usdPerCny).toFixed(2)),
    url: item.url,
    coverUrl: item.picUrl,
    shopName: item.shopName,
    paidCount: item.paidCount,
    stage: item.stage,
    source: '拍立淘',
    editionScore: item.editionScore,
    anchorCNY,
    priceMedianCNY: stats.median,
    priceAvgCNY: stats.avg === null ? null : Number(stats.avg.toFixed(2))
  }))
}

/** Only async exit: converts CNY bounds to the app-wide USD QueryResult prices. */
export async function itemsToQueryResult(
  items: readonly TaobaoItem[],
  ctx: TaobaoSearchContext,
  listUrl?: string | null
): Promise<QueryResult> {
  const usdToCny = await getUsdToDisplayRate('CNY')
  const anchorCNY = ctx.internationalPriceUsd
    ? ctx.internationalPriceUsd * usdToCny
    : null
  const rankCtx: EditionContext = { catalogNumber: ctx.catalogNumber, identityTokens: ctx.identityTokens }
  // Score a wider candidate pool in page order: 拍立淘 ranks by visual
  // similarity, so the target CD can sit behind books showing the same art.
  const candidates = items.slice(0, TAOBAO_CANDIDATE_ITEMS)
  const ranked = rankAndFilter(candidates, rankCtx, true)
  const kept = rejectOutlierPrices(ranked, anchorCNY)
  if (kept.length === 0) {
    return { ...notFound('taobao'), error: '拍立淘未返回有效的 CD 商品' }
  }
  // Price statistics should describe the target release, not every visually
  // similar item in the 拍立淘 feed. With no album-name words available (no
  // text source) fall back to all rows; with words available, see the guard.
  const relevant = kept.filter(item => identityScore(item, rankCtx) > 0)
  // 拍立淘 ranks by visual similarity: a cover photo of Battersea Power
  // Station also matches books and posters showing the same building. When the
  // text sources gave us distinctive album words but not one row contains
  // them, none of these listings is the target CD — reporting them as `found`
  // would put an unrelated book into the price comparison and archive form.
  if (rankCtx.identityTokens && rankCtx.identityTokens.length > 0 && relevant.length === 0) {
    return { ...notFound('taobao'), error: '拍立淘结果与目标专辑不匹配' }
  }
  // Only rows that belong to the target release (or all rows when no text
  // source provided identity words) reach the app, capped in page order.
  const priced = relevant.length > 0 ? relevant : kept
  const shown = priced.slice(0, TAOBAO_MAX_RESULT_ITEMS)
  const stats = priceStatsCNY(shown)
  // Both conversions race the same cached rates promise; running them together
  // keeps a slow rate API from costing two sequential 300ms waits.
  const [priceMin, priceMax] = await Promise.all([
    stats.min === null ? Promise.resolve(null) : convertToUSDWithFallback(stats.min, 'CNY'),
    stats.max === null ? Promise.resolve(null) : convertToUSDWithFallback(stats.max, 'CNY')
  ])
  const primary = shown[0]
  const annotated = shown.map(item => ({
    ...item,
    anchorCNY,
    priceMedianCNY: stats.median,
    priceAvgCNY: stats.avg
  }))
  const result: QueryResult = {
    platform: 'taobao',
    name: primary.title,
    artist: null,
    priceMin,
    priceMax,
    coverUrl: primary.picUrl,
    link: primary.url,
    status: 'found'
  }
  const normalizedListUrl = normalizeTaobaoListPageUrl(listUrl)
  if (normalizedListUrl) result.listUrl = normalizedListUrl
  return withRawItems(result, itemsToRawItems(annotated, stats, anchorCNY, 1 / usdToCny))
}

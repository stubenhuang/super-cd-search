import type { QueryResult } from '../../shared/types'
import { coverSourceRank, normalizeTaobaoCoverUrl } from '../../shared/taobao-search'
import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'

export interface TaobaoSearchContext {
  catalogNumber: string
  /** Best official cover for the 拍立淘 upload. */
  preferredCoverUrl: string | null
  /** Median international price (USD) used to anchor the CNY price band. */
  internationalPriceUsd: number | null
  /** Distinctive words from the text-platform album name, for result ranking. */
  identityTokens: readonly string[]
}

const RAW_IMAGE_KEYS = ['coverUrl', 'imageUrl', 'cover_image', 'image', 'pic_url', 'img'] as const

interface CoverCandidate {
  url: string
  rank: number
  order: number
}

/**
 * Official white-background covers (CDJapan > HMV > Tower > Yahoo) match
 * Taobao main images far better than Discogs user photos, which are last.
 */
export function resolveTaobaoCover(textResults: readonly QueryResult[]): string | null {
  const candidates: CoverCandidate[] = []
  let order = 0
  for (const result of textResults) {
    const urls: string[] = []
    if (result.coverUrl) urls.push(result.coverUrl)
    const rawItems = Array.isArray(result.rawItems) ? result.rawItems : []
    for (const row of rawItems) {
      if (!row || typeof row !== 'object') continue
      for (const key of RAW_IMAGE_KEYS) {
        const value = row[key]
        if (typeof value === 'string' && value) urls.push(value)
      }
    }
    for (const raw of urls) {
      const url = normalizeTaobaoCoverUrl(raw)
      if (!url || !isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) continue
      candidates.push({ url, rank: coverSourceRank(url), order: order++ })
    }
  }
  candidates.sort((a, b) => b.rank - a.rank || a.order - b.order)
  return candidates[0]?.url ?? null
}

/** Median of text-platform minimum prices; null when no usable international price exists. */
export function internationalPriceAnchor(textResults: readonly QueryResult[]): number | null {
  const prices = textResults
    .filter(result => result.status === 'found')
    .map(result => result.priceMin)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b)
  if (prices.length === 0) return null
  const mid = Math.floor(prices.length / 2)
  return prices.length % 2 === 1 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2
}

const GENERIC_IDENTITY_WORDS = new Set([
  'the', 'and', 'for', 'with', 'album', 'music', 'japan', 'japanese', 'new',
  'cd', 'disc', 'sacd', 'edition', 'remaster', 'limited', 'music', 'cd音乐'
])

/**
 * 拍立淘 sorts by visual similarity, so the same cover returns other albums.
 * Distinctive words of the first (most authoritative) text-source album name
 * let us lift the real release above unrelated "日版首版全新" listings.
 */
export function buildIdentityTokens(textResults: readonly QueryResult[]): string[] {
  for (const result of textResults) {
    if (result.status !== 'found') continue
    const source = result.name ?? ''
    const tokens = source.toLowerCase().match(/[a-z0-9一-鿿]{3,}/g) ?? []
    const useful = [...new Set(tokens.filter(token => !GENERIC_IDENTITY_WORDS.has(token)))]
    if (useful.length > 0) return useful.slice(0, 8)
  }
  return []
}

export function buildTaobaoSearchContext(
  catalogNumber: string,
  textResults: readonly QueryResult[]
): TaobaoSearchContext {
  return {
    catalogNumber,
    preferredCoverUrl: resolveTaobaoCover(textResults),
    internationalPriceUsd: internationalPriceAnchor(textResults),
    identityTokens: buildIdentityTokens(textResults)
  }
}

import type { ProductItem } from '../types'

/** Fields consumed from `api.mercari.jp/v2/entities:search` responses. */
export interface MercariApiItem {
  id?: string
  name?: string
  price?: string | number | null
  status?: string | null
  thumbnails?: string[] | null
  itemConditionId?: string | null
  itemType?: string | null
  sellerId?: string | null
  created?: string | null
  updated?: string | null
  categoryId?: string | null
  itemBrand?: { name?: string } | null
  auction?: { highestBid?: string | number | null; endTime?: string | null } | null
}

export interface MercariApiResponse {
  meta?: { numFound?: string | number | null; nextPageToken?: string | null }
  items?: MercariApiItem[]
  searchCondition?: { keyword?: string | null }
}

const CONDITION_LABELS: Record<string, string> = {
  '1': '新品、未使用',
  '2': '未使用に近い',
  '3': '目立った傷や汚れなし',
  '4': 'やや傷や汚れあり',
  '5': '傷や汚れあり',
  '6': '全体的に状態が悪い'
}

export interface MercariParseResult {
  items: ProductItem[]
  totalResults: number | null
}

/** Pure: merge several captured `entities:search` responses by item id. */
export function parseMercariResponses(payloads: unknown[], limit = 50): MercariParseResult {
  const responses = payloads.filter(isResponse)
  const byId = new Map<string, ProductItem>()
  let totalResults: number | null = null
  for (const res of responses) {
    if (res.meta?.numFound !== undefined && res.meta?.numFound !== null) {
      const n = Number(res.meta.numFound)
      // Dead-end recommendation responses report numFound 0.
      if (Number.isFinite(n) && n > (totalResults ?? -1)) totalResults = n
    }
    for (const raw of res.items ?? []) {
      if (!raw?.id || byId.has(raw.id)) continue
      byId.set(raw.id, toProductItem(raw))
    }
  }
  return { items: [...byId.values()].slice(0, limit), totalResults }
}

function isResponse(v: unknown): v is MercariApiResponse {
  return typeof v === 'object' && v !== null && Array.isArray((v as MercariApiResponse).items)
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function isoFromUnixSeconds(value: string | null | undefined): string | null {
  if (!value) return null
  const ms = Number(value) * 1000
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null
}

function toProductItem(raw: MercariApiItem): ProductItem {
  const id = raw.id ?? ''
  return {
    source: 'mercari',
    id,
    title: raw.name?.trim() ?? '',
    price: finiteNumber(raw.price),
    currency: 'JPY',
    url: `https://jp.mercari.com/item/${id}`,
    imageUrl: raw.thumbnails?.[0] ?? null,
    condition: raw.itemConditionId ? (CONDITION_LABELS[raw.itemConditionId] ?? raw.itemConditionId) : null,
    seller: raw.sellerId ?? null,
    bidCount: null,
    buyNowPrice: null,
    endTime: isoFromUnixSeconds(raw.created),
    status: raw.status ?? null,
    extra: {
      itemType: raw.itemType ?? null,
      categoryId: raw.categoryId ?? null,
      brand: raw.itemBrand?.name ?? null,
      updated: isoFromUnixSeconds(raw.updated),
      auction: raw.auction ?? null
    }
  }
}

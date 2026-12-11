import {
  TAOBAO_IMAGE_ARRAY_KEYS,
  TAOBAO_IMAGE_ARRAY_SCAN,
  TAOBAO_IMAGE_KEYS,
  TAOBAO_IMAGE_MAX_DEPTH,
  TAOBAO_IMAGE_OBJECT_KEYS,
  TAOBAO_ITEM_ARRAY_KEYS,
  TAOBAO_ITEM_URL_PREFIX,
  classifyTaobaoArrayPath,
  normalizeTaobaoCoverUrl,
  taobaoArrayKeyRank,
  type TaobaoArrayTier
} from '../../shared/taobao-search'
import type { ResponseMeta } from './capture'

export type TaobaoItemStage = 'image:pailitao'

export interface TaobaoItem {
  title: string
  itemId: string
  priceCNY: number | null
  picUrl: string | null
  shopName: string | null
  paidCount: number | null
  url: string | null
  stage: TaobaoItemStage
  editionScore: number
  priceMedianCNY: number | null
  priceAvgCNY: number | null
  anchorCNY: number | null
}

/** Safety ceiling for a single response body; the app-wide cap is applied later. */
const MAX_ITEMS_PER_RESPONSE = 60
const TITLE_KEYS = ['title', 'raw_title', 'itemTitle', 'item_title', 'name']
const ID_KEYS = ['nid', 'itemId', 'item_id', 'id', 'itemNumId']
const PRICE_KEYS = ['price', 'view_price', 'priceText', 'priceCny', 'priceCNY', 'viewPrice']
const SHOP_KEYS = ['shopName', 'nick', 'sellerNick', 'shop', 'storeName']
const PAID_KEYS = ['view_sales', 'sold', 'payCount', 'soldQuantity', 'paidCount', 'biz30day']

function firstString(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return null
}

function cleanTitle(raw: string): string {
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
}

/** mtop returns `mtopjsonp1({...})`; plain JSON is passed through unchanged. */
export function stripJsonp(body: string): string {
  const text = String(body ?? '').trim()
  if (!text) return ''
  if (text.startsWith('{') || text.startsWith('[')) return text
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open > 0 && close > open) return text.slice(open + 1, close).trim()
  return text
}

/** Parse "¥1,280" / "88元" / "1.2万" / "88-120" into a CNY number. */
export function parsePriceCNY(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const first = text.split(/[-~—]/)[0]
  const wan = /万/.test(first)
  const match = first.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/)
  if (!match) return null
  const num = Number(match[1]) * (wan ? 10_000 : 1)
  return Number.isFinite(num) && num > 0 ? num : null
}

function parsePaidCount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== 'string') return null
  const match = value.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(万)?/)
  if (!match) return null
  const num = Number(match[1]) * (match[2] ? 10_000 : 1)
  return Number.isFinite(num) ? Math.round(num) : null
}

/** Strings, `{url}` objects and image arrays all occur in mtop item rows. */
function imageFromValue(value: unknown, depth = 0): string | null {
  if (typeof value === 'string' || typeof value === 'number') {
    return normalizeTaobaoCoverUrl(String(value).trim())
  }
  if (depth >= TAOBAO_IMAGE_MAX_DEPTH || !value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, TAOBAO_IMAGE_ARRAY_SCAN)) {
      const url = imageFromValue(entry, depth + 1)
      if (url) return url
    }
    return null
  }
  const row = value as Record<string, unknown>
  for (const key of TAOBAO_IMAGE_OBJECT_KEYS) {
    const url = imageFromValue(row[key], depth + 1)
    if (url) return url
  }
  return null
}

/** First usable https image URL across all known flat / nested image fields. */
export function firstImageUrl(row: Record<string, unknown>): string | null {
  for (const key of [...TAOBAO_IMAGE_KEYS, ...TAOBAO_IMAGE_ARRAY_KEYS]) {
    const url = imageFromValue(row[key])
    if (url) return url
  }
  return null
}

function looksLikeItem(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  const hasTitle = TITLE_KEYS.some(key => typeof row[key] === 'string' && String(row[key]).trim())
  const hasId = ID_KEYS.some(key => row[key] !== undefined && row[key] !== null)
  return hasTitle && hasId
}

function collectItemArrays<T>(
  value: unknown,
  maxDepth: number,
  makeHit: (rows: unknown[], path: readonly string[]) => T
): T[] {
  const out: T[] = []
  const seen = new Set<unknown[]>()
  const walk = (node: unknown, depth: number, path: readonly string[]): void => {
    if (depth > maxDepth || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      if (node.length > 0 && node.some(looksLikeItem) && !seen.has(node)) {
        seen.add(node)
        out.push(makeHit(node, path))
      }
      for (const child of node.slice(0, 80)) {
        if (child && typeof child === 'object') walk(child, depth + 1, path)
      }
      return
    }
    const row = node as Record<string, unknown>
    for (const key of TAOBAO_ITEM_ARRAY_KEYS) {
      const child = row[key]
      if (child && typeof child === 'object') walk(child, depth + 1, [...path, key])
    }
    for (const [key, child] of Object.entries(row)) {
      if (TAOBAO_ITEM_ARRAY_KEYS.includes(key)) continue
      if (child && typeof child === 'object') walk(child, depth + 1, [...path, key])
    }
  }
  walk(value, 0, [])
  return out
}

/** Depth-bounded search for arrays of item-shaped rows in mtop payloads. */
export function pickItemArrays(value: unknown, maxDepth = 6): unknown[][] {
  return collectItemArrays(value, maxDepth, rows => rows)
}

export interface ItemArrayHit {
  rows: unknown[]
  /** Object keys leading to the array; no array indices. */
  path: readonly string[]
  tier: TaobaoArrayTier
  /** Preference of the first search-list key in `path` (lower wins). */
  keyRank: number
}

/**
 * Same traversal as `pickItemArrays`, but classified by path so the search
 * result list can be kept separate from 猜你喜欢 / 推荐 modules that arrive in
 * the very same `mtop.relationrecommend` payload.
 */
export function rankItemArrays(value: unknown, maxDepth = 6): ItemArrayHit[] {
  return collectItemArrays(value, maxDepth, (rows, path) => ({
    rows,
    path,
    tier: classifyTaobaoArrayPath(path),
    keyRank: taobaoArrayKeyRank(path)
  }))
}

export function normalizeTaobaoItem(row: unknown, stage: TaobaoItemStage = 'image:pailitao'): TaobaoItem | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const source = row as Record<string, unknown>
  const title = cleanTitle(firstString(source, TITLE_KEYS) ?? '')
  const idRaw = firstString(source, ID_KEYS)
  const itemId = idRaw ? idRaw.replace(/\D/g, '').slice(0, 20) : ''
  if (!title || !itemId || itemId.length < 6) return null
  const priceCNY = PRICE_KEYS.map(key => parsePriceCNY(source[key])).find(v => v !== null) ?? null
  const picUrl = firstImageUrl(source)
  const paidCount = PAID_KEYS.map(key => parsePaidCount(source[key])).find(v => v !== null) ?? null
  return {
    title,
    itemId,
    priceCNY,
    picUrl,
    shopName: firstString(source, SHOP_KEYS),
    paidCount,
    url: `${TAOBAO_ITEM_URL_PREFIX}${itemId}`,
    stage,
    editionScore: 0,
    priceMedianCNY: null,
    priceAvgCNY: null,
    anchorCNY: null
  }
}

/**
 * Structure-only diagnostics for a captured response: never logs values, only
 * array paths/lengths and the key names of their first row. Used to calibrate
 * the capture rules after a Taobao page redesign.
 */
export function describeBodyShape(body: string): string {
  let parsed: unknown
  try { parsed = JSON.parse(stripJsonp(body)) } catch { return 'non-json' }
  const arrays: string[] = []
  const walk = (node: unknown, depth: number, path: readonly string[]): void => {
    if (depth > 7 || !node || typeof node !== 'object' || arrays.length >= 20) return
    if (Array.isArray(node)) {
      if (node.length > 0 && node[0] && typeof node[0] === 'object' && !Array.isArray(node[0])) {
        const keys = Object.keys(node[0] as Record<string, unknown>).slice(0, 24).join('|')
        arrays.push(`${path.join('.') || '(root)'}=${node.length}:[${keys}]`)
      }
      for (const child of node.slice(0, 5)) walk(child, depth + 1, path)
      return
    }
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (child && typeof child === 'object') walk(child, depth + 1, [...path, key])
    }
  }
  walk(parsed, 0, [])
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? Object.keys(parsed as Record<string, unknown>).slice(0, 20).join('|')
    : 'array'
  return `root=${root} arrays=${arrays.slice(0, 20).join(';')}`
}

const ARRAY_TIERS: readonly TaobaoArrayTier[] = ['search', 'fallback', 'recommend']

/** Parse one captured 拍立淘 response body into flat, de-duplicated rows. */
export function parseTaobaoItems(body: string, _meta: ResponseMeta): TaobaoItem[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonp(body))
  } catch {
    return []
  }
  const items: TaobaoItem[] = []
  const seen = new Set<string>()
  const hits = rankItemArrays(parsed)
  // Never mix tiers: a couple of genuine search rows beat a full recommendation
  // feed. If no known list key is present, fall back rather than return nothing.
  for (const tier of ARRAY_TIERS) {
    const group = hits.filter(hit => hit.tier === tier).sort((a, b) => a.keyRank - b.keyRank)
    for (const hit of group) {
      for (const row of hit.rows) {
        const item = normalizeTaobaoItem(row)
        if (!item || seen.has(item.itemId)) continue
        seen.add(item.itemId)
        items.push(item)
        if (items.length >= MAX_ITEMS_PER_RESPONSE) return items
      }
    }
    if (items.length > 0) break
  }
  return items
}

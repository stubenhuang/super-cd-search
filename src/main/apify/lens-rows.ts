import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'

/**
 * One row of the Lens `visual_matches` dataset. Unlike `ApifyListing`, these
 * rows keep the source site and the full-resolution image: the Taobao chain
 * needs both to find a mirror listing and compare its main image with the cover.
 */
export interface LensRow {
  title: string | null
  source: string | null
  url: string | null
  image: string | null
  position: number | null
  price: number | null
  currency: string | null
  cached: boolean | null
}

/** A mirror-site row that points at a concrete Taobao item. */
export interface TaobaoCandidate {
  itemId: string
  link: string
  imageUrl: string
  title: string | null
  source: string
  mirrorUrl: string
  position: number | null
}

const MIRROR_SOURCE = /(taobao|淘宝|tmall|天猫)/i
const ITEM_ID_IN_PATH = /\/catalog\/product\/(\d{9,15})\/?/i
const ITEM_ID_IN_QUERY = /[?&]id=(\d{9,15})(?:&|$)/i
const ITEM_ID_LAST_SEGMENT = /\/(\d{9,15})(?:\/|\.html|$)/i

/** Accept bare arrays, the usual wrapper objects, or a single row. */
function toRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (!raw || typeof raw !== 'object') return []
  const obj = raw as Record<string, unknown>
  for (const key of ['products', 'items', 'data', 'results']) {
    if (Array.isArray(obj[key])) return obj[key] as unknown[]
  }
  return [obj]
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/[¥￥,\s]/g, ''))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Lens URLs are absolute; tolerate the protocol-relative / http forms anyway. */
function normalizeUrl(value: unknown): string | null {
  const raw = readString(value)
  if (!raw) return null
  const normalized = raw.startsWith('//') ? `https:${raw}`
    : raw.startsWith('http://') ? `https://${raw.slice('http://'.length)}` : raw
  return isSafeExternalUrl(normalized) && !isPrivateNetworkUrl(normalized) ? normalized : null
}

export function normalizeLensRows(raw: unknown): LensRow[] {
  const rows: LensRow[] = []
  for (const row of toRows(raw)) {
    if (!row || typeof row !== 'object') continue
    const obj = row as Record<string, unknown>
    const source = readString(obj.source)
    const title = readString(obj.title)
    const url = normalizeUrl(obj.url ?? obj.link)
    const image = normalizeUrl(obj.image ?? obj.imageUrl)
    const position = readNumber(obj.position)
    const price = readNumber(obj.price)
    const currency = readString(obj.currency)
    const cached = typeof obj.cached === 'boolean' ? obj.cached : null
    if (!source && !title && !url && !image) continue
    rows.push({ title, source, url, image, position, price, currency, cached })
  }
  return rows
}

/**
 * Extract a Taobao item id from a mirror-site URL. The measured shape is
 * `https://t-b.ru.com/catalog/product/662037619770/`; the query-parameter and
 * last-segment forms are fallbacks for when the mirror changes its layout.
 */
export function parseTaobaoItemId(url: string): string | null {
  if (!isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  const pathMatch = ITEM_ID_IN_PATH.exec(parsed.pathname)
  if (pathMatch) return pathMatch[1]
  const queryMatch = ITEM_ID_IN_QUERY.exec(parsed.search)
  if (queryMatch) return queryMatch[1]
  const lastMatch = ITEM_ID_LAST_SEGMENT.exec(parsed.pathname)
  return lastMatch ? lastMatch[1] : null
}

/** Only alicdn main images are downloaded for the edition comparison. */
export function isAlicdnImageUrl(url: string): boolean {
  if (!isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) return false
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return hostname === 'alicdn.com' || hostname.endsWith('.alicdn.com')
  } catch {
    return false
  }
}

export function taobaoItemLink(itemId: string): string {
  return `https://item.taobao.com/item.htm?id=${itemId}`
}

/**
 * Keep only rows that look like a Taobao/Tmall mirror listing with an alicdn
 * main image and a resolvable item id. Dedupe by item id and preserve Lens'
 * relevance order (position). `cap` bounds how many images we download.
 */
export function selectTaobaoCandidates(rows: readonly LensRow[], cap: number): TaobaoCandidate[] {
  const byId = new Map<string, TaobaoCandidate>()
  for (const row of rows) {
    if (!row.source || !MIRROR_SOURCE.test(row.source)) continue
    if (!row.url || !row.image || !isAlicdnImageUrl(row.image)) continue
    const itemId = parseTaobaoItemId(row.url)
    if (!itemId || byId.has(itemId)) continue
    byId.set(itemId, {
      itemId,
      link: taobaoItemLink(itemId),
      imageUrl: row.image,
      title: row.title,
      source: row.source,
      mirrorUrl: row.url,
      position: row.position
    })
  }
  return [...byId.values()]
    .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity))
    .slice(0, Math.max(0, cap))
}

import type { CDDetails, Platform } from './types'

export const DETAIL_KEYS = ['label', 'format', 'country', 'released', 'genre'] as const
export type DetailKey = (typeof DETAIL_KEYS)[number]

/** A minimal view of a search result used for detail aggregation. */
export interface DetailSource {
  platform?: Platform
  details?: CDDetails | null
}

export interface DetailAggregation {
  details: CDDetails
  /** The source with the most valid detail fields (undefined when all sources are empty). */
  best: DetailSource | null
}

export function emptyCDDetails(): CDDetails {
  return { label: null, format: null, country: null, released: null, genre: null }
}

/** Treat trimmed, non-empty values as valid detail data. */
export function isValidDetailValue(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function countValidDetailFields(details?: CDDetails | null): number {
  if (!details) return 0
  return DETAIL_KEYS.reduce((count, key) => count + (isValidDetailValue(details[key]) ? 1 : 0), 0)
}

export function missingDetailKeys(details?: CDDetails | null): DetailKey[] {
  return DETAIL_KEYS.filter(key => !isValidDetailValue(details?.[key]))
}

export function hasAllDetailFields(details?: CDDetails | null): boolean {
  return missingDetailKeys(details).length === 0
}

/**
 * Return the details only when at least one field carries data, else undefined.
 *
 * The platform scrapers build a full `CDDetails` object and only want to attach
 * it when it is not entirely empty (`CDDetails` has exactly the five
 * `DETAIL_KEYS`), so this replaces the per-module "hasFormat || hasReleased ||
 * …" predicates that each listed a slightly different subset of the fields.
 */
export function detailsOrUndefined(details: CDDetails): CDDetails | undefined {
  return DETAIL_KEYS.some(key => isValidDetailValue(details[key])) ? details : undefined
}

/**
 * Fill the fields `target` is still missing from `incoming`, trimming values.
 *
 * Shared by the 智能搜索 pipeline and the renderer's detail modal, which both
 * used to carry their own copy of this loop.
 */
export function fillMissingDetails(target: CDDetails, incoming?: CDDetails | null): void {
  if (!incoming) return
  for (const key of DETAIL_KEYS) {
    if (!isValidDetailValue(target[key]) && isValidDetailValue(incoming[key])) {
      target[key] = incoming[key].trim()
    }
  }
}

/**
 * Aggregate detail fields from several sources.
 *
 * Sources are ordered by the number of valid fields they carry (descending);
 * the richest source therefore "swallows" poorer sources on every field it
 * defines. Poorer sources are still consulted for the fields the richer ones
 * left empty, which fills the aggregate as completely as possible. Ties keep
 * the input order, so callers can pass a preferred-platform order.
 */
export function aggregateDetails(sources: readonly DetailSource[]): DetailAggregation {
  const scored = sources
    .map((source, index) => ({ source, score: countValidDetailFields(source.details), index }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)

  const details = emptyCDDetails()

  for (const entry of scored) {
    // A non-zero score guarantees a non-null details object.
    const sourceDetails = entry.source.details!
    for (const key of DETAIL_KEYS) {
      const value = sourceDetails[key]
      if (details[key] === null && isValidDetailValue(value)) {
        details[key] = value.trim()
      }
    }
  }

  return {
    details,
    best: scored[0]?.source ?? null
  }
}

export const DETAIL_TEXT_LABELS = {
  condition: '品相',
  catalogNumber: '目录号',
  title: '标题',
  label: '厂牌',
  format: '格式',
  genre: '类型',
  country: '国家',
  released: '发行时间',
  // Buyer-facing copy uses 编号 (the seller's stock code); the value still
  // comes from the Feishu 库存位置 column. One label shared by 复制详情, the
  // 入库 dialog copy and the Feishu `detail` column.
  stockLocation: '编号'
} as const

export type DetailTextLabels = Record<keyof typeof DETAIL_TEXT_LABELS, string>

/** Placeholder shown for an empty field in the 上架 drawer UI, not in copy text. */
export const DETAIL_TEXT_MISSING = '—'

/**
 * Fixed buyer-facing 现货/图片 notice after the album attributes and before
 * 编号 (when those groups exist), with exactly one blank line between
 * surviving groups. Unlike `DETAIL_TEXT_LABELS` it is unconditional and is
 * not affected by custom labels or `hasContent`.
 */
export const DETAIL_TEXT_STOCK_NOTE = '本店均为现货，因款式多未放细节图，具体图片请私聊获取'

export interface FormatCDDetailTextInput {
  catalogNumber: string
  name?: string | null
  artist?: string | null
  details?: CDDetails | null
  /** 品相 column; empty omits the row from the copy text (the drawer shows a dash). */
  condition?: string | null
  /** 库存位置 column, labelled 编号 in the copy text; empty omits that row. */
  stockLocation?: string | null
  /** Omit the whole block when no product data beyond the catalog number exists. */
  requireContent?: boolean
  labels?: Partial<DetailTextLabels>
}

function detailTextLabel(key: keyof DetailTextLabels, custom?: Partial<DetailTextLabels>): string {
  return custom?.[key] ?? DETAIL_TEXT_LABELS[key]
}

/** Marketplace title: `歌手名 专辑名`, skipping whichever part is missing. */
export function buildCDTitleText(name?: string | null, artist?: string | null): string {
  const parts: string[] = []
  if (isValidDetailValue(artist)) parts.push(artist.trim())
  if (isValidDetailValue(name)) parts.push(name.trim())
  return parts.join(' ')
}

/**
 * The one copy/detail format shared by the 上架页「复制详情」, the 入库 dialog's
 * copy action and Feishu's `detail` column. When present, the marketplace title
 * leads as its own line WITHOUT a "标题:" label, followed by 品相, the album
 * attributes (目录号 / 厂牌 / 格式 / 类型 / 国家 / 发行时间) and the buyer-facing
 * 编号 label (whose value is the 库存位置 column). Each of those is a group of
 * rows; surviving groups are separated by exactly one blank line, so the
 * unconditional in-stock/image notice (`DETAIL_TEXT_STOCK_NOTE`) has one blank
 * line before and after it while its neighbouring groups exist. The notice is
 * not part of `labels` or `hasContent`.
 * Rows whose attribute has no value are omitted entirely (no label, no dash),
 * and empty groups are dropped; `DETAIL_TEXT_MISSING` is only used by the 上架
 * drawer's field rows.
 *
 * `DETAIL_TEXT_LABELS.title` is kept for label-type compatibility but is no
 * longer rendered: the first line is the title itself.
 */
export function formatCDDetailText(input: FormatCDDetailTextInput & { requireContent: true }): string | null
export function formatCDDetailText(input: FormatCDDetailTextInput & { requireContent?: false }): string
export function formatCDDetailText(input: FormatCDDetailTextInput): string | null {
  const catalog = input.catalogNumber.trim()
  const title = buildCDTitleText(input.name, input.artist)
  const details = input.details
  const label = (key: keyof DetailTextLabels): string => detailTextLabel(key, input.labels)
  /** Only a trimmed, non-empty value produces a `label: value` row. */
  const row = (key: keyof DetailTextLabels, raw: string | null | undefined): string[] =>
    isValidDetailValue(raw) ? [`${label(key)}: ${raw.trim()}`] : []

  const hasContent = title.length > 0 ||
    isValidDetailValue(input.condition) ||
    isValidDetailValue(input.stockLocation) ||
    (details ? DETAIL_KEYS.some(key => isValidDetailValue(details[key])) : false)
  if (input.requireContent && !hasContent) return null

  const groups: string[][] = [
    title ? [title] : [],
    row('condition', input.condition),
    [
      ...row('catalogNumber', catalog),
      ...row('label', details?.label),
      ...row('format', details?.format),
      ...row('genre', details?.genre),
      ...row('country', details?.country),
      ...row('released', details?.released)
    ],
    [DETAIL_TEXT_STOCK_NOTE],
    row('stockLocation', input.stockLocation)
  ]
  return groups
    .filter(lines => lines.length > 0)
    .map(lines => lines.join('\n'))
    .join('\n\n')
}


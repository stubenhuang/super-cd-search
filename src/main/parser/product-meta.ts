import { JSDOM } from 'jsdom'
import { collectUrls } from './search-html'

/**
 * Fields readable from a CDJapan / Neowing `/product/<catalog>` page.
 * Readability strips <meta>, so these pages need their own deterministic
 * parser instead of `parser/readability.ts`.
 */
export interface DirectProductRecord {
  catalogNumber: string | null
  jan: string | null
  title: string | null
  description: string | null
  keywords: string[]
  coverUrl: string | null
  artist: string | null
  label: string | null
  released: string | null
  format: string | null
  priceYen: number | null
  priceText: string | null
  link: string | null
  /** Raw bilingual spec table, kept for debugging and field mapping. */
  spec: Record<string, string>
}

const MAX_VALUE_CHARS = 300

function clean(value: string | null | undefined): string | null {
  const text = (value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE_CHARS)
  return text || null
}

function normalizedKey(value: string): string {
  return value.normalize('NFKC').replace(/[:：]\s*$/, '').trim().toLowerCase()
}

function hasKey(key: string, ...needles: string[]): boolean {
  return needles.some(needle => key.includes(needle))
}

/** NFKC turns full-width digits/￥ into ASCII before the amount is read. */
export function parseYen(value: string | null): number | null {
  if (!value) return null
  const text = value.normalize('NFKC')
  const match = text.match(/(?:¥|￥)\s*([\d,]+)|([\d,]+)\s*(?:円|yen)/i)
  const digits = (match?.[1] ?? match?.[2])?.replace(/,/g, '')
  if (!digits) return null
  const amount = Number(digits)
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

function metaContent(doc: Document, key: string): string | null {
  const selector = `meta[property="${key}"], meta[name="${key}"]`
  return clean(doc.querySelector(selector)?.getAttribute('content'))
}

/** Read tr/th/td and dl/dt/dd pairs inside the product spec block. */
function readSpec(doc: Document): Record<string, string> {
  const spec: Record<string, string> = {}
  const blocks = doc.querySelectorAll('.prod-spec, [class*="prod-spec"], table.spec, dl.prod-spec, dl.spec')
  for (const block of blocks) {
    for (const row of block.querySelectorAll('tr')) {
      const key = clean(row.querySelector('th')?.textContent) ?? clean(row.querySelector('td')?.textContent)
      const cells = [...row.querySelectorAll('td')].map(cell => clean(cell.textContent))
      const value = cells.length > 1 ? cells[1] : cells[0]
      if (key && value && key !== value) spec[normalizedKey(key)] = value
    }
    let pendingKey: string | null = null
    for (const node of block.querySelectorAll('dt,dd')) {
      if (node.localName === 'dt') pendingKey = clean(node.textContent)
      else if (pendingKey) {
        const value = clean(node.textContent)
        if (value) spec[normalizedKey(pendingKey)] = value
        pendingKey = null
      }
    }
  }
  return spec
}

function specValue(spec: Record<string, string>, ...needles: string[]): string | null {
  for (const [key, value] of Object.entries(spec)) {
    if (hasKey(key, ...needles)) return value
  }
  return null
}

export function parseDirectProductHtml(html: string, pageUrl: string): DirectProductRecord {
  const empty: DirectProductRecord = {
    catalogNumber: null, jan: null, title: null, description: null, keywords: [],
    coverUrl: null, artist: null, label: null, released: null, format: null,
    priceYen: null, priceText: null, link: pageUrl, spec: {}
  }
  let doc: Document
  try {
    doc = new JSDOM(html, { url: pageUrl }).window.document
  } catch {
    return empty
  }

  const spec = readSpec(doc)
  const keywordsRaw = metaContent(doc, 'keywords')
  const cover = metaContent(doc, 'og:image')
  const priceText = specValue(spec, '価格', 'price')

  return {
    ...empty,
    catalogNumber: specValue(spec, 'catalog no', '商品番号', '規格品番', '品番'),
    jan: specValue(spec, 'jan/isbn', 'jan', 'ean'),
    title: metaContent(doc, 'og:title') ?? clean(doc.querySelector('title')?.textContent),
    description: metaContent(doc, 'og:description'),
    keywords: keywordsRaw ? keywordsRaw.split(/[,、]/).map(clean).filter((v): v is string => !!v).slice(0, 20) : [],
    coverUrl: cover ? collectUrls([cover], pageUrl, 1)[0] ?? null : null,
    artist: specValue(spec, 'アーティスト/キャスト', 'アーティスト', 'artist', 'credits'),
    label: specValue(spec, '販売', 'レーベル', 'label'),
    released: specValue(spec, '発売日', 'release date'),
    format: specValue(spec, 'メディア', 'product type', 'number of discs'),
    priceYen: parseYen(priceText),
    priceText,
    spec
  }
}

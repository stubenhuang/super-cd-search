import * as cheerio from 'cheerio'
import type { AnyNode } from 'domhandler'
import type { ProductItem } from '../types'
import { parseYen } from '../http'

export interface SurugayaParseResult {
  items: ProductItem[]
  totalResults: number | null
}

const TITLE_SELECTORS = ['p.title', 'h3.product-name', '.product-name', '.title', '[itemprop="name"]', 'h3', 'h4']
const PRICE_SELECTORS = ['p.price', 'span.text-red', '.price_teika', '.price_normal', '.price', '[class*="price"]']
const CONDITION_SELECTORS = ['p.condition', '.condition', '.item_condition']
const IMAGE_ATTRS = ['src', 'data-src', 'data-original', 'data-lazy', 'data-echo']

/**
 * Pure: parse a 駿河屋 search page. The site has had several layouts, so the
 * product-detail link is the anchor and the smallest card containing a price
 * and a title is found by walking up its ancestors.
 */
export function parseSurugayaHtml(html: string, limit = 50): SurugayaParseResult {
  const $ = cheerio.load(html)
  const seen = new Set<string>()
  const items: ProductItem[] = []

  $('a[href*="/product/detail/"], a[href*="/product/other/"]').each((_i, anchor) => {
    if (items.length >= limit) return
    const $a = $(anchor)
    const href = $a.attr('href') ?? ''
    const detailUrl = absoluteUrl(href)
    if (!detailUrl) return
    const id = new URL(detailUrl).pathname.split('/').filter(Boolean).pop() ?? ''
    if (!id || seen.has(id)) return

    let $card = $a.parent()
    for (let depth = 0; depth < 6 && $card.length && !$card.is('body'); depth += 1) {
      const text = $card.text()
      if (/[￥¥]\s*[\d,]+|\d[\d,]*\s*円/.test(text) && text.trim().length > $a.text().trim().length + 3) break
      $card = $card.parent()
    }
    if (!$card.length || $card.is('body')) $card = $a.parent()

    const title = firstText($, $card, TITLE_SELECTORS) || clean($a.text()) || clean($a.attr('title') ?? '')
    if (!title) return
    seen.add(id)

    const priceText = firstText($, $card, PRICE_SELECTORS)
    const price = parseYen(priceText) ?? parseYen($card.text().match(/[￥¥]\s*[\d,]+\s*(?:税込)?|[\d,]+\s*円/)?.[0])
    const imageUrl = firstImage($, $card)
    const condition = firstText($, $card, CONDITION_SELECTORS)
    const brand = firstText($, $card, ['p.brand', '.brand'])
    const priceTeika = parseYen(firstText($, $card, ['p.price_teika', '.price_teika']))

    items.push({
      source: 'surugaya',
      id,
      title,
      price,
      currency: 'JPY',
      url: detailUrl,
      imageUrl,
      condition: condition || null,
      seller: null,
      bidCount: null,
      buyNowPrice: null,
      endTime: null,
      status: null,
      extra: { brand: brand || null, listPrice: priceTeika, priceText: priceText || null }
    })
  })

  return { items, totalResults: parseTotal($('body').text()) }
}

function firstText($: cheerio.CheerioAPI, $root: cheerio.Cheerio<AnyNode>, selectors: string[]): string {
  for (const sel of selectors) {
    const t = clean($root.find(sel).first().text())
    if (t) return t
  }
  return ''
}

function firstImage($: cheerio.CheerioAPI, $root: cheerio.Cheerio<AnyNode>): string | null {
  const $img = $root.find('img').first()
  if (!$img.length) return null
  for (const attr of IMAGE_ATTRS) {
    const v = $img.attr(attr)
    if (v && !/blank|loading|noimage/i.test(v)) {
      const resolved = absoluteUrl(v)
      if (resolved) return resolved
    }
  }
  return null
}

function clean(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** Resolve an untrusted href/src without letting one bad attribute abort the page. */
function absoluteUrl(value: string): string | null {
  try {
    return new URL(value, 'https://www.suruga-ya.jp').toString()
  } catch {
    return null
  }
}

/** "検索結果 1,234件" / "検索結果は０件です" → number of results. */
export function parseTotal(bodyText: string): number | null {
  const normalized = bodyText.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  const m = normalized.match(/(?:検索結果|該当|全)\D{0,12}([\d,]+)\s*件/)
  return m?.[1] ? parseYen(m[1]) : null
}

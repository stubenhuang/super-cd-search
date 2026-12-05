import type { SmartSearchSite, CDDetails } from '../../shared/types'
import { SMART_SEARCH_SITE_LABELS } from '../../shared/smart-search'
import { DETAIL_KEYS, isValidDetailValue } from '../../shared/details'
import type { CompressedContent } from '../parser/readability'
import type { SearchPageContent } from '../parser/search-html'

const DETAIL_FIELD_NAMES: Record<keyof CDDetails, string> = {
  label: 'label (record label)',
  format: 'format (CD, SACD, LP, Blu-spec CD, etc.)',
  country: 'country of release',
  released: 'release date',
  genre: 'genre / style'
}

/**
 * Build the prompt used by the 智能搜索 detail-fetch step. The LLM is only
 * asked for the fields that are currently missing and is explicitly told not
 * to touch existing values.
 *
 * The webpage content passed in already includes the page's JSON-LD
 * structured data (see compressHtml), which Japanese retailers embed as the
 * authoritative source for genre/label/format/release date. The prompt tells
 * the model to prefer that section, then normalizes values to the same
 * conventions Discogs produces (English genre/country names, "CD, Album"
 * style formats, ISO dates) so the detail modal shows consistent output
 * regardless of source platform.
 */
export function buildDetailFillPrompt(
  site: SmartSearchSite,
  catalogNumber: string,
  content: CompressedContent,
  missingFields: (keyof CDDetails)[],
  knownDetails: CDDetails
): string {
  const requestedFields = missingFields.length > 0 ? missingFields : [...DETAIL_KEYS]
  const knownLines = DETAIL_KEYS
    .filter(key => isValidDetailValue(knownDetails[key]))
    .map(key => `- ${DETAIL_FIELD_NAMES[key]}: ${knownDetails[key]}`)
    .join('\n')

  const missingLines = requestedFields
    .map(key => `    "${key}": "extracted value or null"`)
    .join(',\n')

  return `You are a CD/vinyl metadata extractor specialized in Japanese music retail pages.

Site: ${SMART_SEARCH_SITE_LABELS[site]}
Catalog Number: ${catalogNumber}
Page URL: ${content.pageUrl}

Webpage Content:
${content.text}

Known details (already collected for this candidate — do NOT change or return these):
${knownLines || '(none)'}

Missing fields to find on this page:
${requestedFields.map(key => `- ${DETAIL_FIELD_NAMES[key]}`).join('\n')}

Extract ONLY the missing fields from the webpage content above and return a JSON object in exactly this shape:

{
  "details": {
${missingLines}
  }
}

Rules:
1. If the page contains a "[STRUCTURED DATA]" section, trust it first — it is machine-readable metadata embedded by the shop and is more reliable than prose. Use its values for the matching fields (genre, label, format, released).
2. Normalize values to standard Discogs-style conventions so results look consistent across platforms:
   - country: use the English country name ("Japan", "US", "UK", ...). The Japanese "国内" means "Japan" (domestic release); "輸入盤"/"輸入" means an import (leave as the stated country, e.g. "UK", "US", or null when unspecified).
   - format: use the Discogs style, e.g. "CD, Album", "CD, Album, Stereo", "SACD", "LP, Reissue". The Japanese "CDアルバム" → "CD, Album", "SHM-CD" stays "SHM-CD", "Blu-spec CD" stays as-is.
   - released: prefer an ISO date "YYYY-MM-DD" (e.g. "2015年06月17日" → "2015-06-17"); fall back to the year alone when only a year is given.
   - genre: translate Japanese genre names to English ("クラシック" → "Classical", "ジャズ" → "Jazz", "ロック" → "Rock", "ポップス" → "Pop", "アニメ" → "Anime", "サウンドトラック" → "Soundtrack"), and combine multiple genres with ", ".
   - label: keep the label name exactly as written (proper noun, no translation).
3. Set a field to null when it cannot be found clearly on the page — never invent or guess values.
4. Do not return fields that were listed as already known.
5. If the page shows multiple releases/formats, prefer the one matching the catalog number above.
6. Return ONLY the JSON object, no markdown fences, no explanations.`
}

/**
 * Build the prompt for one 智能搜索 web source: the model picks the single
 * highest-confidence result card matching the catalog number and returns a
 * fixed JSON shape. URL fields must be copied verbatim from the numbered URL
 * sections so the caller can validate them against the actual page instead of
 * trusting the model.
 */
export function buildSearchResultPrompt(
  site: SmartSearchSite,
  catalogNumber: string,
  content: SearchPageContent
): string {
  const detailSchema = DETAIL_KEYS.map(key => `    "${key}": "extracted value or null"`).join(',\n')

  return `You are a CD/vinyl metadata extractor specialized in Japanese music retail search pages.

Site: ${SMART_SEARCH_SITE_LABELS[site]}
Catalog Number: ${catalogNumber}
Page URL: ${content.pageUrl}

Webpage Content (cleaned HTML, followed by numbered URL lists and structured data):
${content.text}

Select ONLY the ONE product card whose catalog number / product code matches the catalog number above with the highest confidence. If several cards match, pick the most certain one. Return a single JSON object in exactly this shape:

{
  "found": true,
  "confidence": 0.0,
  "name": "album title or null",
  "artist": "artist name, shop name, or null",
  "priceMin": 3000,
  "priceMax": 3000,
  "priceCurrency": "JPY",
  "priceText": "3000yen",
  "coverUrl": "absolute image URL or null",
  "link": "absolute product detail page URL or null",
  "releaseDate": "release date or null",
  "format": "media format or null",
  "released": "release date or null",
  "label": "record label or null",
  "country": "country of release or null",
  "storeName": "store name or null",
  "details": {
${detailSchema}
  }
}

Rules:
1. "confidence" is a number between 0 and 1: how certain the chosen card matches the catalog number (1.0 = exact catalog-number match, below 0.7 = uncertain, 0 = no match). If no card clearly matches, return {"found": false, "confidence": 0} with every other field null.
2. "coverUrl" must be copied verbatim from the numbered [IMAGE URLS] section; "link" must be copied verbatim from [LINK URLS]. Never invent, rewrite or resolve a URL yourself.
3. "link" must point to a single product detail page. It must NEVER be the search page, a category page, a recommendation widget or a tracking/redirect URL. Set it to null when no product detail link is present.
4. Prices stay in the page's original currency: put the numeric amount in priceMin/priceMax, the ISO code (JPY, USD, EUR, GBP, CNY) in priceCurrency and the visible label in priceText. Do NOT convert currencies. If only one price exists, use it for both.
5. If the page contains a "[STRUCTURED DATA]" section, trust it first for details; on a results list it may cover only the first product, so prefer the card matching the catalog number.
6. Normalize details to the same conventions used elsewhere: ${DETAIL_FIELD_NAMES.country} in English ("国内" means "Japan"), ${DETAIL_FIELD_NAMES.released} as ISO "YYYY-MM-DD" when possible, ${DETAIL_FIELD_NAMES.genre} translated to English, ${DETAIL_FIELD_NAMES.label} unchanged. Only the five keys above belong in "details".
7. Never invent or guess values; use null for anything unclear. Do not return "rawItems" or any key outside this schema.
8. Return ONLY the JSON object, no markdown fences, no explanations.`
}

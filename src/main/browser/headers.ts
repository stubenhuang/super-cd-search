/**
 * Accept-Language header shared by the browser-driving modules.
 *
 * The Japanese retailers (Kojima / CDJapan) and the barcode providers serve
 * a localized page that is still parseable in English, so they all use the
 * same `ja,en` string. Keeping one constant stops the literal drifting
 * between the query modules, the barcode providers and the 智能搜索 web
 * sources.
 */

/** Japanese-first, with an English fallback. */
export const JA_ACCEPT_LANGUAGE = { 'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8' } as const

/** Plain-HTTP sources have no Chrome to supply a User-Agent. */
export const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** Headers for the deterministic plain-HTTP sources (product pages / Reader / XML). */
export const HTTP_TEXT_HEADERS: Record<string, string> = {
  ...JA_ACCEPT_LANGUAGE,
  'User-Agent': BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7'
}


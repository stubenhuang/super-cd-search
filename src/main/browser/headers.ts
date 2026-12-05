/**
 * Accept-Language header shared by the browser-driving modules.
 *
 * The Japanese retailers (Kojima / CDJapan) and the barcode providers serve
 * a localized page that is still parseable in English, so they all use the
 * same `ja,en` string. Keeping one constant stops the literal drifting
 * between the query modules, the barcode providers and the LLM enrichment
 * sources.
 */

/** Japanese-first, with an English fallback. */
export const JA_ACCEPT_LANGUAGE = { 'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8' } as const


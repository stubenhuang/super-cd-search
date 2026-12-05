import { describe, it, expect } from 'vitest'
import { buildDetailFillPrompt, buildSearchResultPrompt } from '../src/main/llm/prompt'
import { SMART_SEARCH_SITES, SMART_SEARCH_SITE_LABELS } from '../src/shared/smart-search'
import type { CDDetails, SmartSearchSite } from '../src/shared/types'

const content = {
  text: 'Album title here',
  pageUrl: 'https://example.com/item/1',
  imageUrls: ['https://example.com/cover.jpg'],
  linkUrls: ['https://example.com/release/1']
}

const known: CDDetails = { label: 'Known Label', format: 'CD', country: null, released: null, genre: null }

describe('buildDetailFillPrompt', () => {
  it('includes site name, catalog number and page URL', () => {
    const prompt = buildDetailFillPrompt('cdjapan', 'UCCG-90530', content, ['released', 'genre'], known)
    expect(prompt).toContain('CDJapan')
    expect(prompt).toContain('UCCG-90530')
    expect(prompt).toContain('https://example.com/item/1')
    expect(prompt).toContain('Album title here')
  })

  it('maps every smart-search web site to a human-readable name', () => {
    for (const site of SMART_SEARCH_SITES) {
      expect(buildDetailFillPrompt(site, 'X-1', content, ['label'], known))
        .toContain(`Site: ${SMART_SEARCH_SITE_LABELS[site]}`)
    }
  })

  it('asks only for the missing fields and lists already-known values', () => {
    const prompt = buildDetailFillPrompt('cdjapan', 'ABC-123', content, ['released', 'genre'], known)
    expect(prompt).toContain('Missing fields to find')
    expect(prompt).toContain('release date')
    expect(prompt).toContain('genre / style')
    expect(prompt).toContain('Known Label')
    expect(prompt).toContain('CD')
    expect(prompt).toContain('do NOT change or return these')
    expect(prompt).toContain('Return ONLY the JSON object')
  })

  it('asks for every detail field when none are missing (safety fallback)', () => {
    const prompt = buildDetailFillPrompt('cdjapan', 'ABC-123', content, [], known)
    expect(prompt).toContain('"label"')
    expect(prompt).toContain('"format"')
    expect(prompt).toContain('"country"')
    expect(prompt).toContain('"released"')
    expect(prompt).toContain('"genre"')
  })

  it('instructs the model to prefer the structured-data section', () => {
    const prompt = buildDetailFillPrompt('kojima', 'ABC-123', content, ['genre'], known)
    expect(prompt).toContain('[STRUCTURED DATA]')
  })

  it('instructs normalization to Discogs-style conventions', () => {
    const prompt = buildDetailFillPrompt('kojima', 'ABC-123', content, ['country', 'format', 'released', 'genre'], known)
    expect(prompt).toContain('国内')
    expect(prompt).toContain('Japan')
    expect(prompt).toContain('CD, Album')
    expect(prompt).toContain('YYYY-MM-DD')
    expect(prompt).toContain('クラシック')
    expect(prompt).toContain('Classical')
  })
})

describe('buildSearchResultPrompt', () => {
  const content = {
    text: '<div class="card">Album 3000yen</div>\n[IMAGE URLS]\n1. https://st.example/cover.jpg\n[LINK URLS]\n1. https://shop.example/product/X-1',
    pageUrl: 'https://shop.example/search?q=X-1',
    imageUrls: ['https://st.example/cover.jpg'],
    linkUrls: ['https://shop.example/product/X-1'],
    structuredData: []
  }

  it('injects the site label, catalog number and cleaned content', () => {
    const prompt = buildSearchResultPrompt('cdjapan', 'X-1', content)
    expect(prompt).toContain('Site: CDJapan')
    expect(prompt).toContain('X-1')
    expect(prompt).toContain(content.pageUrl)
    expect(prompt).toContain('[IMAGE URLS]')
    expect(prompt).toContain('class="card"')
  })

  it('labels both web sites distinctly', () => {
    for (const site of SMART_SEARCH_SITES) {
      expect(buildSearchResultPrompt(site as SmartSearchSite, 'X-1', content))
        .toContain(`Site: ${SMART_SEARCH_SITE_LABELS[site]}`)
    }
  })

  it('pins the output schema and the safety rules', () => {
    const prompt = buildSearchResultPrompt('cdjapan', 'X-1', content)
    for (const key of ['"found"', '"confidence"', '"priceCurrency"', '"coverUrl"', '"link"', '"details"', '"genre"', '"storeName"']) {
      expect(prompt).toContain(key)
    }
    expect(prompt).toContain('ONE product card')
    expect(prompt).toContain('highest confidence')
    expect(prompt).toContain('NEVER be the search page')
    expect(prompt).toContain('"link" must be copied verbatim from [LINK URLS]')
    expect(prompt).toContain('Do NOT convert currencies')
    expect(prompt).toContain('Do not return "rawItems"')
  })

  it('explains the confidence scale and the high-confidence threshold', () => {
    const prompt = buildSearchResultPrompt('kojima', 'X-1', content)
    expect(prompt).toContain('number between 0 and 1')
    expect(prompt).toContain('below 0.7 = uncertain')
    expect(prompt).toContain('{"found": false, "confidence": 0}')
    expect(prompt).toContain('"confidence": 0.0')
  })
})

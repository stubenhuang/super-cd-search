import { SMART_SEARCH_SITE_LABELS } from '../../../shared/smart-search'
import { isBlockedText } from '../../parser/search-html'
import {
  parseReaderMarkdown, type ReaderMarkdownResult, type ReaderResultBlock
} from '../../parser/reader-markdown'
import { parseYen } from '../../parser/product-meta'
import { fetchHttpText } from '../../network/http-text'
import { contentForCard, emptyExtraction, normalizeDeterministicExtraction } from '../../llm/deterministic-result'
import type { LlmSearchExtraction } from '../../llm/search-result'
import { hintsFromReaderBlocks, type CatalogHintBus } from '../catalog-hints'
import { throttleOptions, type ReaderConfig } from '../smart-search-sources'

export interface ReaderResolverOptions {
  config: ReaderConfig
  catalogNumber: string
  signal: AbortSignal
  deadlineAt: number
  hintBus: CatalogHintBus
}

/** Only safe catalog/JAN tokens may be interpolated into the forwarded URL. */
const SAFE_QUERY_TOKEN = /^[A-Za-z0-9_-]{3,32}$/

function bestBlock(result: ReaderMarkdownResult): ReaderResultBlock | null {
  const qualified = result.blocks.filter(block => block.matchedCatalog && block.fieldHits.length >= 3)
  if (qualified.length === 0) return null
  return qualified.sort((a, b) =>
    b.fieldHits.length - a.fieldHits.length ||
    Number(!!b.host) - Number(!!a.host) ||
    Number(!!b.url) - Number(!!a.url)
  )[0]
}

function fieldAfter(snippet: string, labels: string, pattern: string): string | null {
  const match = snippet.normalize('NFKC').match(new RegExp(`(?:${labels})[^\\p{L}\\p{N}]{0,6}(${pattern})`, 'iu'))
  return match?.[1]?.trim() ?? null
}

/**
 * A3: Yahoo! JAPAN quoted search via Jina Reader. Snippets are second-hand,
 * so a candidate needs an exact catalog token, >=3 CD fields and (preferably)
 * a whitelisted external link. Hints are published before any early return.
 */
export async function resolveReaderMarkdown(options: ReaderResolverOptions): Promise<LlmSearchExtraction> {
  const { config, catalogNumber, signal, hintBus } = options
  const site = config.site
  if (!SAFE_QUERY_TOKEN.test(catalogNumber)) return emptyExtraction(site)

  const url = config.searchUrl(catalogNumber)
  const response = await fetchHttpText(url, {
    signal,
    throttle: throttleOptions(config),
    headers: { Accept: 'text/plain; charset=utf-8, text/markdown;q=0.9' }
  })
  if (response.status >= 400 || isBlockedText(response.text)) {
    throw new Error(`${site} reader returned ${response.status}`)
  }
  const result = parseReaderMarkdown(response.text, url, {
    catalogNumber,
    allowedHosts: config.allowedHosts
  })
  if (result.blocked) throw new Error(`${site} reader page is blocked`)

  // Publish JAN -> 品番 evidence even when this site's own card is too weak.
  for (const hint of hintsFromReaderBlocks(result, catalogNumber)) hintBus.publish(hint)

  const block = bestBlock(result)
  if (!block) return emptyExtraction(site)

  const snippet = block.snippet
  const link = block.url && result.linkUrls.includes(block.url) ? block.url : null
  const confidence = link && block.host ? 0.8 : 0.72
  const yen = parseYen(snippet)
  const payload: Record<string, unknown> = {
    found: true,
    confidence,
    name: block.title ?? snippet.slice(0, 120),
    artist: fieldAfter(snippet, 'アーティスト名?|Artist', '[^\\s、,;；]{2,60}'),
    priceCurrency: 'JPY',
    priceText: yen !== null ? `¥${yen}` : null,
    link,
    released: fieldAfter(snippet, '発売日|Release Date', '\\d{4}[/\\-.年]\\d{1,2}[/\\-.月]\\d{1,2}'),
    label: fieldAfter(snippet, 'レーベル|販売元|Label', '[^\\s、,;；]{2,40}'),
    storeName: SMART_SEARCH_SITE_LABELS[site],
    details: {
      label: fieldAfter(snippet, 'レーベル|販売元|Label', '[^\\s、,;；]{2,40}'),
      format: null,
      country: null,
      released: fieldAfter(snippet, '発売日|Release Date', '\\d{4}[/\\-.年]\\d{1,2}[/\\-.月]\\d{1,2}'),
      genre: null
    }
  }
  const extraction = normalizeDeterministicExtraction(
    payload,
    contentForCard(url, { text: result.text, linkUrls: result.linkUrls }),
    { searchUrl: url, productLinkPattern: config.productLinkPattern }
  )
  return extraction ?? emptyExtraction(site)
}

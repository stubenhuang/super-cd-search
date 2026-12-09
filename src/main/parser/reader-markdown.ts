import { collectUrls, isBlockedText, MAX_LINK_URLS } from './search-html'
import { containsCatalogToken, isDirectableCatalog } from '../../shared/catalog'

export {
  READER_ALLOWED_HOSTS, READER_DENY_HOSTS, READER_FIELD_KEYS,
  CATALOG_FIELD_KEYS, READER_LINK_PATTERN, readerHostAllowed
} from './reader-hosts'
import {
  READER_ALLOWED_HOSTS, READER_FIELD_KEYS, READER_LINK_PATTERN,
  readerHostAllowed, readerLinkPatternFor
} from './reader-hosts'

export interface ReaderResultBlock {
  title: string | null
  /** Whitelisted external URL only; null for text-only snippets. */
  url: string | null
  host: string | null
  snippet: string
  fieldHits: string[]
  matchedCatalog: boolean
  suggestedCatalog: string | null
}

export interface ReaderMarkdownResult {
  pageUrl: string
  text: string
  blocks: ReaderResultBlock[]
  imageUrls: string[]
  linkUrls: string[]
  blocked: boolean
}

export interface ParseReaderMarkdownOptions {
  catalogNumber: string
  allowedHosts?: readonly string[]
}

const MIN_READER_CHARS = 80
const MAX_TEXT_CHARS = 32000
const MAX_SNIPPET_CHARS = 600
const MAX_VALUE_CHARS = 300
const CATALOG_LABEL = '(?:規格品番|規格番号|商品番号|商品コード|カタログ番号|品番|型番|Catalog\\s*No\\.?)'

/** Count distinct field labels, longest first, so 品番 is not counted inside 規格品番. */
function fieldHits(text: string): string[] {
  let remaining = text.normalize('NFKC')
  const hits: string[] = []
  for (const label of [...READER_FIELD_KEYS].sort((a, b) => b.length - a.length)) {
    if (remaining.toUpperCase().includes(label.toUpperCase())) {
      hits.push(label)
      remaining = remaining.replace(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ')
    }
  }
  return hits
}

const NON_CATALOG_TOKENS = new Set(['JAN', 'EAN', 'SKU', 'ISBN', 'CD', 'SACD', 'DVD', 'LP'])

/** First 品番-looking token after a catalog label that is not the query itself. */
function suggestedCatalog(text: string, catalogNumber: string): string | null {
  const normalized = text.normalize('NFKC')
  const pattern = new RegExp(`${CATALOG_LABEL}[^A-Z0-9]{0,8}([A-Z0-9][A-Z0-9-]{1,31})`, 'gi')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(normalized))) {
    const token = match[1].toUpperCase().replace(/-+$/, '')
    if (/^\d+$/.test(token) || NON_CATALOG_TOKENS.has(token)) continue
    if (!isDirectableCatalog(token)) continue
    if (token.replace(/-/g, '') === catalogNumber.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '')) continue
    return token
  }
  return null
}

function hostOf(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** Jina Reader returns the target page as Markdown with a metadata preamble. */
function bodyOf(markdown: string): string {
  const marker = markdown.indexOf('Markdown Content:')
  return (marker >= 0 ? markdown.slice(marker + 'Markdown Content:'.length) : markdown)
    .replace(/\r/g, '')
    .trim()
}

function splitBlocks(body: string): string[] {
  const blocks: string[] = []
  let current: string[] = []
  for (const line of body.split('\n')) {
    if (/^\s*(\d+\.|#{1,6}\s)/.test(line) && current.length > 0) {
      blocks.push(current.join('\n'))
      current = []
    }
    current.push(line)
  }
  if (current.length > 0) blocks.push(current.join('\n'))
  return blocks.filter(block => block.trim().length > 0).slice(0, 60)
}

/**
 * Parse the Yahoo! JAPAN result page forwarded by `r.jina.ai` into evidence
 * blocks. Untrusted input: only https URLs on the CD-domain whitelist become
 * candidate links, and rate-limit/security-check bodies are flagged as blocked.
 */
export function parseReaderMarkdown(
  markdown: string,
  pageUrl: string,
  options: ParseReaderMarkdownOptions
): ReaderMarkdownResult {
  const body = bodyOf(markdown)
  const text = body.slice(0, MAX_TEXT_CHARS)
  const allowed = options.allowedHosts ?? READER_ALLOWED_HOSTS
  const hostPattern = allowed === READER_ALLOWED_HOSTS ? READER_LINK_PATTERN : readerLinkPatternFor(allowed)

  const blocks: ReaderResultBlock[] = []
  const urls: string[] = []
  for (const raw of splitBlocks(body)) {
    const snippet = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS)
    const link = raw.match(/\]\((https?:\/\/[^)\s]+)\)/)?.[1] ??
      raw.match(/(?:^|\s)(https?:\/\/[^\s)\]]+)/)?.[1] ?? null
    const host = hostOf(link)
    const whitelisted = !!link && readerHostAllowed(host) && hostPattern.test(link) &&
      !/r\.jina\.ai|search\.yahoo\.co\.jp/.test(host ?? '')
    const url = whitelisted ? link : null
    if (url) urls.push(url)
    const hits = fieldHits(snippet)
    blocks.push({
      title: raw.match(/\[([^\]]+)\]\(/)?.[1]?.trim().slice(0, MAX_VALUE_CHARS) ?? null,
      url,
      host: whitelisted ? host : null,
      snippet,
      fieldHits: hits,
      matchedCatalog: containsCatalogToken(snippet, options.catalogNumber),
      suggestedCatalog: whitelisted
        ? suggestedCatalog(snippet, options.catalogNumber)
        : null
    })
  }

  return {
    pageUrl,
    text,
    blocks,
    imageUrls: [],
    linkUrls: collectUrls(urls, pageUrl, MAX_LINK_URLS, hostPattern),
    blocked: isBlockedText(markdown) || text.length < MIN_READER_CHARS
  }
}

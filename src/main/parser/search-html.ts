import { JSDOM } from 'jsdom'
import { extractStructuredData } from './readability'
import { isSafeExternalUrl, isPrivateNetworkUrl } from '../security/urls'

/**
 * Signatures of WAF/rate-limit/error pages that must never be handed to the
 * LLM or cached as "no results". Retailers serve these with HTTP 200 or 4xx/5xx
 * bodies that are still long enough to look like a real page.
 */
const BLOCKED_PAGE_PATTERNS = [
  'local_rate_limited',
  '<title>403 Forbidden',
  '<title>429 Too Many Requests',
  'ご覧になろうとしているページは現在表示できません',
  'Just a moment...',
  'しばらくお待ちください',
  'セキュリティ検証の実行',
  'challenges.cloudflare.com',
  'cf-challenge-running',
  'Attention Required! | Cloudflare',
  'Access Denied',
  '<title>500 Internal Server Error',
  // Plain-HTTP sources (Jina Reader Markdown / NDL RSS) are not HTML pages:
  // these signatures catch their rate-limit and security-check bodies too.
  'Warning: Target URL returned error',
  '通常と異なるトラフィック',
  '同時アクセス数の上限',
  'Security check'
]

export function isBlockedPage(html: string): boolean {
  return BLOCKED_PAGE_PATTERNS.some(pattern => html.includes(pattern))
}

/** Same guard for Markdown / XML text bodies returned by the HTTP sources. */
export function isBlockedText(text: string): boolean {
  return isBlockedPage(text)
}

/** Body HTML cap; the numbered URL/structured-data sections are appended afterwards. */
export const MAX_BODY_CHARS = 32000
export const MAX_IMAGE_URLS = 30
export const MAX_LINK_URLS = 60
const MAX_CLASS_CHARS = 120

export interface SearchPageContent {
  text: string
  pageUrl: string
  imageUrls: string[]
  linkUrls: string[]
  structuredData: string[]
}

export interface PrepareSearchHtmlOptions {
  /** Product-detail links are listed first so they survive the link cap. */
  productLinkPattern?: RegExp
  maxBodyChars?: number
  maxImageUrls?: number
  maxLinkUrls?: number
}

const REMOVE_SELECTORS = 'script,style,noscript,svg,iframe,nav,footer,header,[hidden]'

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Resolve candidates against the page URL and keep only safe, public URLs. */
export function collectUrls(
  values: Array<string | null | undefined>,
  pageUrl: string,
  limit: number,
  preferred?: RegExp
): string[] {
  const seen = new Set<string>()
  const preferredUrls: string[] = []
  const rest: string[] = []
  for (const value of values) {
    if (!value) continue
    const trimmed = value.trim()
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) continue
    let absolute: string
    try {
      absolute = new URL(trimmed, pageUrl).href
    } catch {
      continue
    }
    if (!isSafeExternalUrl(absolute) || isPrivateNetworkUrl(absolute) || seen.has(absolute)) continue
    seen.add(absolute)
    ;(preferred?.test(absolute) ? preferredUrls : rest).push(absolute)
  }
  return [...preferredUrls, ...rest].slice(0, limit)
}

export function numberedSection(title: string, urls: string[]): string {
  if (urls.length === 0) return ''
  return `\n[${title}]\n${urls.map((url, index) => `${index + 1}. ${url}`).join('\n')}\n`
}

/**
 * Clean a retailer search-results page for the LLM extractor.
 *
 * Unlike compressHtml (Readability, single article), this keeps card markup,
 * href/src attributes and absolute URL lists so the model can point at an exact
 * URL that the code can validate against. Site HTML is untrusted input: scripts,
 * hidden blocks and private-network URLs never reach the prompt.
 */
export function prepareSearchHtml(
  html: string,
  pageUrl: string = 'about:blank',
  options: PrepareSearchHtmlOptions = {}
): SearchPageContent {
  const maxBodyChars = options.maxBodyChars ?? MAX_BODY_CHARS
  const structuredData = extractStructuredData(html)
  let body = ''
  let imageValues: Array<string | null | undefined> = []
  let linkValues: Array<string | null | undefined> = []

  try {
    const doc = new JSDOM(html, { url: pageUrl }).window.document
    for (const node of doc.querySelectorAll(REMOVE_SELECTORS)) node.remove()
    for (const node of doc.querySelectorAll('[style*="display:none"],[style*="display: none"]')) node.remove()
    // Long hashed class lists burn tokens without carrying metadata.
    for (const node of doc.querySelectorAll('[class]')) {
      const value = node.getAttribute('class') ?? ''
      if (value.length > MAX_CLASS_CHARS) node.setAttribute('class', value.slice(0, MAX_CLASS_CHARS))
    }

    imageValues = [...doc.querySelectorAll('img')].map(node =>
      node.getAttribute('src') || node.getAttribute('data-src') ||
      node.getAttribute('data-original') || node.getAttribute('data-lazy-src'))
    linkValues = [...doc.querySelectorAll('a[href]')].map(node => node.getAttribute('href'))
    body = doc.body?.innerHTML.replace(/\s+/g, ' ').trim() ?? ''
  } catch {
    body = stripTags(html)
  }

  const imageUrls = collectUrls(imageValues, pageUrl, options.maxImageUrls ?? MAX_IMAGE_URLS)
  const linkUrls = collectUrls(linkValues, pageUrl, options.maxLinkUrls ?? MAX_LINK_URLS, options.productLinkPattern)

  let text = body
  if (text.length > maxBodyChars) {
    text = text.slice(0, maxBodyChars) + '\n...[truncated]'
  }
  text += numberedSection('IMAGE URLS', imageUrls)
  text += numberedSection('LINK URLS', linkUrls)
  if (structuredData.length > 0) {
    text += `\n[STRUCTURED DATA]\n${structuredData.join('\n')}\n`
  }

  return { text, pageUrl, imageUrls, linkUrls, structuredData }
}

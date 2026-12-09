import { JSDOM } from 'jsdom'
import { comparableCatalogNumber } from '../../shared/catalog'
import { isBlockedText } from './search-html'

/** One `<item>` of the NDL Search OpenSearch RSS response. */
export interface NdlRecord {
  title: string | null
  creator: string | null
  publisher: string | null
  date: string | null
  identifiers: string[]
  /** Null unless an identifier is exactly equivalent to the queried catalog. */
  matchedIdentifier: string | null
  price: string | null
  description: string | null
  link: string | null
  category: string | null
}

export interface NdlSearchResult {
  pageUrl: string
  items: NdlRecord[]
  blocked: boolean
  /** A body that is neither RSS nor a recognized error page. */
  malformed: boolean
}

const MAX_ITEMS = 10
const MAX_VALUE_CHARS = 300

function clean(value: string | null | undefined): string | null {
  const text = (value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE_CHARS)
  return text || null
}

/** `localName` ignores dc:/dcndl: namespace prefixes. */
function childrenByLocalName(node: Element, name: string): Element[] {
  return [...node.children].filter(child => child.localName === name)
}

function firstText(node: Element, name: string): string | null {
  return clean(childrenByLocalName(node, name)[0]?.textContent)
}

function allText(node: Element, name: string): string[] {
  return childrenByLocalName(node, name)
    .map(child => clean(child.textContent))
    .filter((value): value is string => !!value)
}

/**
 * NDL Search OpenSearch returns server-side RSS/XML. Only an exact 発売番号 hit
 * counts; a fuzzy title hit would attach the wrong bibliographic record to a CD.
 */
export function parseNdlOpenSearch(xml: string, pageUrl: string, catalogNumber: string): NdlSearchResult {
  const result: NdlSearchResult = { pageUrl, items: [], blocked: false, malformed: false }
  const head = xml.slice(0, 500)
  if (isBlockedText(xml) || /\b429\b|同時アクセス数の上限|Too Many Requests/.test(head)) {
    result.blocked = true
    return result
  }

  let doc: Document
  try {
    doc = new JSDOM(xml, { contentType: 'text/xml' }).window.document
  } catch {
    result.malformed = true
    return result
  }
  const channel = [...doc.children].find(node => node.localName === 'rss')?.getElementsByTagName('channel')[0] ??
    doc.getElementsByTagName('channel')[0]
  if (!channel || doc.querySelector('parsererror')) {
    result.malformed = true
    return result
  }

  const needle = comparableCatalogNumber(catalogNumber)
  for (const item of [...doc.getElementsByTagName('item')].slice(0, MAX_ITEMS)) {
    const identifiers = allText(item, 'identifier')
    result.items.push({
      title: firstText(item, 'title'),
      creator: firstText(item, 'creator'),
      publisher: firstText(item, 'publisher'),
      date: firstText(item, 'date'),
      identifiers,
      matchedIdentifier: needle.length >= 4
        ? identifiers.find(id => comparableCatalogNumber(id) === needle) ?? null
        : null,
      price: firstText(item, 'price'),
      description: firstText(item, 'description'),
      link: firstText(item, 'link'),
      category: firstText(item, 'category')
    })
  }
  return result
}

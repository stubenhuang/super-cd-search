/**
 * Yahoo! JAPAN snippet domain whitelist and CD field labels.
 *
 * Kept free of jsdom/parser imports so the URL-verification script can bundle
 * the source config table offline, and so hint scoring never loads a DOM.
 */

/** Domains whose Yahoo! JAPAN result snippets carry CD metadata (other_ways.md §2 A3). */
export const READER_ALLOWED_HOSTS: readonly string[] = [
  'tower.jp', 'www.biccamera.com', 'books.rakuten.co.jp', 'item.rakuten.co.jp',
  'search.rakuten.co.jp', 'www.neowing.co.jp', 'www.cdjapan.co.jp',
  'joshinweb.jp', 'diskunion.net', 'www.hmv.co.jp', 'www.suruga-ya.jp',
  'shopping.yahoo.co.jp', 'www.amazon.co.jp', '7net.omni7.jp',
  'shopping.bookoff.co.jp', 'shopping.jreast.co.jp', 'jp.mercari.com',
  'paypayfleamarket.yahoo.co.jp', 'www.taobao.com',
  'sonymusic.co.jp', 'avex.jp', 'columbia.jp', 'universal-music.co.jp',
  'wmg.jp', 'marquee.co.jp', 'kojimarokuon.com', 'anamall.ana.co.jp',
  'mikiki.tokyo.jp', 'www.cadenza-cd.com', 'www.wakuwakudo.net',
  'www.aria-cd.com', 'classicalcd.la.coocan.jp', 'ml.naxos.jp',
  'wmlife.themedia.jp', 'www.cdjournal.com', 'vgmdb.net', 'ebravo.jp'
]

/** Social/noise domains that must never become evidence or a candidate link. */
export const READER_DENY_HOSTS: readonly string[] = [
  'facebook.com', 'reddit.com', 'x.com', 'twitter.com', 'instagram.com',
  'youtube.com', 'tiktok.com', 'pinterest.com', 'quora.com'
]

export const READER_FIELD_KEYS: readonly string[] = [
  '規格品番', '規格番号', '商品番号', '商品コード', 'カタログ番号', '品番', '型番',
  'JAN', 'EAN', 'SKU', '発売日', 'アーティスト', '収録曲', 'レーベル',
  '販売元', '定価', '価格', '総曲数', '収録時間'
]

/** Labels that introduce a 品番 token (longest first to avoid substring hits). */
export const CATALOG_FIELD_KEYS: readonly string[] = [
  '規格品番', '規格番号', '商品番号', '商品コード', 'カタログ番号', '品番', '型番'
]

const escapeHost = (host: string) => host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** https + whitelisted host (or a subdomain of it), never a lookalike suffix. */
export const READER_LINK_PATTERN = new RegExp(
  `^https:\\/\\/(?:[^/?#]*\\.)?(?:${READER_ALLOWED_HOSTS.map(escapeHost).join('|')})(?:\\/|[?#]|$)`,
  'i'
)

export function readerHostAllowed(host: string | null): boolean {
  if (!host) return false
  const lower = host.toLowerCase()
  if (READER_DENY_HOSTS.some(deny => lower === deny || lower.endsWith(`.${deny}`))) return false
  return READER_ALLOWED_HOSTS.some(allowed => lower === allowed || lower.endsWith(`.${allowed}`))
}

/** Build the same host pattern for a custom whitelist (used by parser tests). */
export function readerLinkPatternFor(hosts: readonly string[]): RegExp {
  return new RegExp(
    `^https:\\/\\/(?:[^/?#]*\\.)?(?:${hosts.map(escapeHost).join('|')})(?:\\/|[?#]|$)`,
    'i'
  )
}

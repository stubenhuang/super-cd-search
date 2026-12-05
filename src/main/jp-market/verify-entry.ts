/** Entry point bundled by scripts/verify-search-urls.mjs for --structured probes. */
export { runJpMarketScraper } from './scrape'
export { searchUrl } from './http'
export { closeJpBrowser } from './runtime'
export { cookiesForUrl, MERCARI_COUNTRY_COOKIE } from './cookies'
export { setSocksProxyOverride } from '../settings/proxy'
export { parseCookieInput } from '../../shared/smart-search-cookies'
import { searchUrl } from './http'
import { cookiesForUrl, MERCARI_COUNTRY_COOKIE } from './cookies'
import type { JpMarketSourceId } from '../../shared/types'

/** Cookies for a probe: always inject Mercari's region cookie. */
export function verificationCookies(
  source: JpMarketSourceId,
  keyword: string,
  cookies: Record<string, string>
): Record<string, string> {
  const url = searchUrl(source, keyword)
  const scoped = cookiesForUrl({ 'www.suruga-ya.jp': cookies, 'auctions.yahoo.co.jp': cookies, 'jp.mercari.com': cookies }, url)
  return new URL(url).hostname === 'jp.mercari.com'
    ? { ...scoped, ...MERCARI_COUNTRY_COOKIE }
    : scoped
}

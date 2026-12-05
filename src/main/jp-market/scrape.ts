import type { JpMarketSourceId } from '../../shared/types'
import { resolveJpCookies } from './cookies'
import { searchUrl } from './http'
import { scrapeSurugaya } from './scrapers/surugaya'
import { scrapeYahoo } from './scrapers/yahoo'
import { scrapeMercari } from './scrapers/mercari'
import type { JpPageResult, JpScrapeOptions } from './types'

export interface RunJpMarketOptions {
  keyword: string
  signal: AbortSignal
  cookies?: Record<string, string>
  limit?: number
  timeout?: number
}

/** Dispatch one source, resolving its host-scoped cookies exactly once. */
export async function runJpMarketScraper(
  source: JpMarketSourceId,
  options: RunJpMarketOptions
): Promise<JpPageResult> {
  const url = searchUrl(source, options.keyword)
  const scoped: JpScrapeOptions = {
    ...options,
    cookies: options.cookies ?? resolveJpCookies(url)
  }
  switch (source) {
    case 'surugaya': return scrapeSurugaya(scoped)
    case 'yahoo':
    case 'yahoo_closed': return scrapeYahoo(source, scoped)
    case 'mercari': return scrapeMercari(scoped)
  }
}

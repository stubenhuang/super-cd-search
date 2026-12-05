import type { LLMSettings, QueryResult } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { parseWsaSites, resolveWsaSettings } from '../../shared/wsa'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { WsaClientError } from '../wsa/client'
import { runYuanbaoAgent } from '../wsa/agent'
import { extractionToQueryResult, selectWsaItems, wsaItemsToRawItems } from '../wsa/extract'
import { probeWsaSites } from '../wsa/probe'
import { throwIfAborted } from '../browser/abort'
import { runPlatformQuery } from './runner'
import { notFound, queryError, withRawItems } from './types'

/**
 * 元宝搜索 source: a first-phase catalog-number query, run alongside the other
 * text platforms. `catalogNumber` is BOTH the SearchPro `Query` text and the
 * agent's primary disambiguation key (and the cache key). Probe the configured
 * hostnames one at a time (SearchPro accepts only one domain per `Site`),
 * judging each probe with an agent until one domain yields high-confidence
 * products. A final agent run on that domain may refine the query, reusing the
 * probe's seed without another paid search. ONE structured QueryResult carries
 * one evidence row per high-confidence item; a pure not_found when no domain
 * qualifies.
 *
 * Opt-in paid source; a missing WSA key or incomplete LLM config short-circuits
 * before any request is made. `llm.enabled` (the smart-generation switch) is
 * intentionally NOT checked — only the three connection fields are required.
 */
export function queryYuanbao(
  catalogNumber: string,
  signal?: AbortSignal
): Promise<QueryResult> {
  return runPlatformQuery(catalogNumber, signal, {
    platform: 'yuanbao',
    tag: 'queries.yuanbao',
    // wsa-v7 and earlier held artist/album-keyword results; the catalog number
    // is now the query text itself, so old entries must never be reused.
    cacheContext: 'wsa-v8',
    mapError: (err) => queryError('yuanbao', err instanceof WsaClientError
      ? err.message
      : `元宝搜索失败：${errorMessage(err)}`),
    run: async (runSignal) => {
      // The catalog number IS the SearchPro query and the agent's search term.
      const keyword = catalogNumber
      // getSetting() bypasses getSettings()'s normalization (and the test
      // MockStore ignores electron-store schema defaults), so resolve here.
      const wsa = resolveWsaSettings(getSetting('wsa'))
      const llm = getSetting('llm') as LLMSettings | undefined
      if (!wsa.apiKey.trim()) {
        throw new WsaClientError('请先在设置的「元宝搜索 (WSA)」分区配置服务 API Key', 'missing_key')
      }
      if (!llm?.apiKey || !llm.apiBaseUrl || !llm.model) {
        throw new WsaClientError('请先在「LLM 配置」中填好 API Base URL、API Key 与 Model', 'missing_llm')
      }

      const sites = parseWsaSites(wsa.sites)
      logger.debug('queries.yuanbao', 'site order', {
        catalogNumber,
        siteCount: sites.length,
        fullWeb: sites.length === 0
      })
      const probe = await probeWsaSites({
        catalogNumber, keyword, sites, apiKey: wsa.apiKey, llm, signal: runSignal
      })
      if (probe.status === 'empty') {
        logger.debug('queries.yuanbao', 'no high-confidence item on any site', {
          catalogNumber, attempts: probe.attempts
        })
        return notFound('yuanbao')
      }

      const { site, hits: seed, extraction: probeExtraction } = probe.match
      throwIfAborted(runSignal)
      // Reuse the already-paid seed; only this final run may add refinements,
      // and always on the winning hostname.
      const final = await runYuanbaoAgent(
        catalogNumber, keyword, seed, llm, wsa.apiKey, site, runSignal
      )
      // If the final run degrades, fall back to the probe conclusion as a PAIR
      // (same seed, matching evidence indices), without another paid call.
      const effective = final.extraction.found
        ? final
        : { extraction: probeExtraction, hits: seed }
      if (!final.extraction.found) {
        logger.debug('queries.yuanbao', 'final agent found nothing, reusing probe conclusion', {
          catalogNumber, site: site ?? null
        })
      }
      const result = await extractionToQueryResult(effective.extraction)
      // A pure not_found carries no evidence rows; otherwise every high-confidence
      // item gets its own row in the detail panel and the resultsJson archive.
      if (result.status !== 'found') return result
      return withRawItems(result, wsaItemsToRawItems(selectWsaItems(effective.hits, effective.extraction)))
    }
  })
}

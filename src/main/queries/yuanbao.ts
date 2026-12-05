import type { LLMSettings, QueryResult } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { buildWsaSite, resolveWsaSettings } from '../../shared/wsa'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { WsaClientError, searchWsa } from '../wsa/client'
import { runYuanbaoAgent } from '../wsa/agent'
import { extractionToQueryResult, selectWsaItems, wsaItemsToRawItems } from '../wsa/extract'
import { runPlatformQuery } from './runner'
import { queryError, withRawItems } from './types'

/**
 * 元宝搜索 source: a site-restricted seeded SearchPro search on the shared
 * phase-one keyword, then an agent loop that may refine the query up to
 * MAX_AGENT_SEARCHES times in total before producing ONE structured QueryResult
 * with one evidence row per high-confidence item (a pure not_found when none
 * qualify). `catalogNumber` stays the cache key and is the agent's primary
 * disambiguation clue. Both the seed and every refinement carry the same `Site`
 * value built from the configurable hostname list.
 *
 * Opt-in paid source; a missing WSA key or incomplete LLM config short-circuits
 * before any request is made. `llm.enabled` (the smart-generation switch) is
 * intentionally NOT checked — only the three connection fields are required.
 */
export function queryYuanbao(
  catalogNumber: string,
  keyword: string,
  signal?: AbortSignal
): Promise<QueryResult> {
  return runPlatformQuery(catalogNumber, signal, {
    platform: 'yuanbao',
    tag: 'queries.yuanbao',
    // Multi-item evidence; wsa-v5 held a single row without confidence.
    cacheContext: 'wsa-v6',
    mapError: (err) => queryError('yuanbao', err instanceof WsaClientError
      ? err.message
      : `元宝搜索失败：${errorMessage(err)}`),
    run: async (runSignal) => {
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

      const site = buildWsaSite(wsa.sites)
      logger.debug('queries.yuanbao', 'site restriction', {
        catalogNumber,
        site: site ?? null,
        siteCount: site ? site.split('|').length : 0
      })
      const initialHits = await searchWsa(keyword, wsa.apiKey, site, runSignal)
      logger.debug('queries.yuanbao', 'seed search', {
        catalogNumber, keyword, pageCount: initialHits.length, site: site ?? null
      })
      const { extraction, hits } = await runYuanbaoAgent(
        catalogNumber, keyword, initialHits, llm, wsa.apiKey, site, runSignal
      )
      const result = await extractionToQueryResult(extraction)
      // A pure not_found carries no evidence rows; otherwise every high-confidence
      // item gets its own row in the detail panel and the resultsJson archive.
      if (result.status !== 'found') return result
      return withRawItems(result, wsaItemsToRawItems(selectWsaItems(hits, extraction)))
    }
  })
}

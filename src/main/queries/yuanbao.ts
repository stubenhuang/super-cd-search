import type { LLMSettings, QueryResult } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { WsaClientError, searchWsa } from '../wsa/client'
import { runYuanbaoAgent } from '../wsa/agent'
import { extractionToQueryResult, pickBestWsaHit, wsaHitsToRawItems } from '../wsa/extract'
import { runPlatformQuery } from './runner'
import { queryError, withRawItems } from './types'

/**
 * 元宝搜索 source: a seeded SearchPro search on the shared phase-one keyword,
 * then an agent loop that may refine the query up to MAX_AGENT_SEARCHES times
 * in total before producing ONE structured QueryResult and ONE evidence row.
 * `catalogNumber` stays the cache key and is the agent's primary disambiguation clue.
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
    // One-row evidence semantics; wsa-v3 held the full multi-round hit list.
    cacheContext: 'wsa-v4',
    mapError: (err) => queryError('yuanbao', err instanceof WsaClientError
      ? err.message
      : `元宝搜索失败：${errorMessage(err)}`),
    run: async (runSignal) => {
      const wsa = getSetting('wsa')
      const llm = getSetting('llm') as LLMSettings | undefined
      if (!wsa?.apiKey?.trim()) {
        throw new WsaClientError('请先在设置的「元宝搜索 (WSA)」分区配置服务 API Key', 'missing_key')
      }
      if (!llm?.apiKey || !llm.apiBaseUrl || !llm.model) {
        throw new WsaClientError('请先在「LLM 配置」中填好 API Base URL、API Key 与 Model', 'missing_llm')
      }

      const initialHits = await searchWsa(keyword, wsa.apiKey, runSignal)
      logger.debug('queries.yuanbao', 'seed search', { catalogNumber, keyword, pageCount: initialHits.length })
      const { extraction, hits } = await runYuanbaoAgent(
        catalogNumber, keyword, initialHits, llm, wsa.apiKey, runSignal
      )
      const result = await extractionToQueryResult(extraction)
      // Only the agent's chosen evidence is exposed; the other hits stay in the
      // run context so the detail panel and Feishu table show exactly one row.
      const best = pickBestWsaHit(hits, extraction)
      return best ? withRawItems(result, wsaHitsToRawItems([best])) : result
    }
  })
}

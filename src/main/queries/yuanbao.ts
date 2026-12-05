import type { QueryResult } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { WsaClientError, searchWsa } from '../wsa/client'
import { extractYuanbao, extractionToQueryResult, wsaHitsToRawItems } from '../wsa/extract'
import { runPlatformQuery } from './runner'
import { notFound, queryError, withRawItems } from './types'

/**
 * 元宝搜索 source: one SearchPro call keyed by the shared phase-one keyword,
 * then the configured LLM extracts a full QueryResult. `catalogNumber` stays
 * the cache key and a secondary prompt hint (same convention as queryTaobao).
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
    // Keyword semantics changed (album/artist instead of catalog number).
    cacheContext: 'wsa-v2',
    mapError: (err) => queryError('yuanbao', err instanceof WsaClientError
      ? err.message
      : `元宝搜索失败：${errorMessage(err)}`),
    run: async (runSignal) => {
      const wsa = getSetting('wsa')
      const llm = getSetting('llm')
      if (!wsa?.apiKey?.trim()) {
        throw new WsaClientError('请先在设置的「元宝搜索 (WSA)」分区配置服务 API Key', 'missing_key')
      }
      if (!llm?.apiKey || !llm.apiBaseUrl || !llm.model) {
        throw new WsaClientError('请先在「LLM 配置」中填好 API Base URL、API Key 与 Model', 'missing_llm')
      }

      const hits = await searchWsa(keyword, wsa.apiKey, runSignal)
      logger.debug('queries.yuanbao', 'search pages', { catalogNumber, keyword, pageCount: hits.length })
      if (hits.length === 0) return notFound('yuanbao')

      const rawItems = wsaHitsToRawItems(hits)
      const extraction = await extractYuanbao(catalogNumber, keyword, hits, runSignal)
      const result = await extractionToQueryResult(extraction)
      return withRawItems(result, rawItems)
    }
  })
}

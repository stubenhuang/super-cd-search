import { throttledFetch } from '../throttle'
import { isSafeExternalUrl, isPrivateNetworkUrl } from '../security/urls'
import { errorMessage, normalizeCoverUrl } from '../../shared/utils'
import { isHostAllowed } from '../../shared/wsa'
import { throwIfAborted } from '../browser/abort'
import { logger } from '../logger'

export const WSA_DOMAIN = 'api.wsa.cloud.tencent.com'
export const WSA_SEARCH_URL = `https://${WSA_DOMAIN}/SearchPro`
/** `Cnt` only accepts 10/20/30/40/50; one full-web query per keyword. */
export const WSA_CNT = 10
/** Light throttle for an authenticated API (the 2-6s default is for anonymous web traffic). */
export const WSA_THROTTLE = { minDelay: 300, maxDelay: 800 }

const MAX_QUERY = 200
const MAX_TITLE = 300
const MAX_PASSAGE = 1500
const MAX_CONTENT = 4000
const MAX_SHORT = 100

/** One normalized SearchPro page. All fields stay scalar so the shape is cache-safe. */
export interface WsaHit {
  title: string | null
  url: string | null
  passage: string | null
  content: string | null
  site: string | null
  date: string | null
  score: number | null
  coverUrl: string | null
}

export type WsaErrorKind = 'missing_key' | 'missing_llm' | 'http' | 'business' | 'invalid_response' | 'network' | 'llm' | 'agent'

/** A classified failure so the query entry can show an actionable Chinese message. */
export class WsaClientError extends Error {
  readonly kind: WsaErrorKind
  readonly code?: string

  constructor(message: string, kind: WsaErrorKind, code?: string) {
    super(message)
    this.name = 'WsaClientError'
    this.kind = kind
    this.code = code
  }
}

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function safeUrl(value: unknown): string | null {
  return isSafeExternalUrl(value) && !isPrivateNetworkUrl(value) ? value : null
}

/** `pics[0].origin_url` / `favicon`, after the same cleanups as other scrapers. */
function pickCover(page: Record<string, unknown>): string | null {
  const pics = Array.isArray(page.pics) ? page.pics : []
  const first = pics[0]
  const raw = first && typeof first === 'object' && !Array.isArray(first)
    ? (first as Record<string, unknown>).origin_url
    : page.favicon
  const normalized = normalizeCoverUrl('', typeof raw === 'string' ? raw : null)
  return safeUrl(normalized)
}

/**
 * `Response.Pages` is an array of *stringified* JSON objects. Malformed
 * elements are skipped individually so one bad page never fails the search.
 */
export function parseWsaPages(pages: unknown): WsaHit[] {
  if (!Array.isArray(pages)) return []
  const out: WsaHit[] = []
  let skipped = 0
  for (const raw of pages.slice(0, WSA_CNT)) {
    let item: Record<string, unknown>
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          skipped++
          continue
        }
        item = parsed as Record<string, unknown>
      } catch {
        skipped++
        continue
      }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      item = raw as Record<string, unknown>
    } else {
      skipped++
      continue
    }
    out.push({
      title: str(item.title, MAX_TITLE),
      url: safeUrl(item.url),
      passage: str(item.passage, MAX_PASSAGE),
      content: str(item.content, MAX_CONTENT),
      site: str(item.site, MAX_SHORT),
      date: str(item.date, MAX_SHORT),
      score: num(item.score),
      coverUrl: pickCover(item)
    })
  }
  if (skipped > 0) logger.debug('wsa.client', 'skipped malformed pages', { skipped })
  return out
}

function businessMessage(code: string, message: string, site?: string): string {
  switch (code) {
    case 'UnauthorizedOperation': return '元宝搜索鉴权失败：请检查服务 API Key 是否正确、是否已开通服务'
    case 'RequestLimitExceeded': return '元宝搜索触发频率限制或额度耗尽，请稍后重试'
    case 'ResourceNotFound': return '元宝搜索资源未开通，请先在控制台开通服务'
    case 'ResourceUnavailable': return '元宝搜索资源不可用，请检查账户是否欠费或额度是否用尽'
    case 'InvalidParameter':
      return site
        ? '元宝搜索参数不合法：站点限制（Site）可能不被当前服务档位支持（仅标准版/尊享版/旗舰版），或一次指定多个域名不被接受。请到设置 →「元宝搜索 (WSA)」核对域名、缩减为单个域名，或清空域名列表退回全网检索；本次不会自动重试'
        : '元宝搜索参数不合法，请检查查询词与档位支持的参数'
    // Local classification, not an API code: the site-restricted search was
    // billed but produced nothing usable. Fail loudly instead of silently
    // falling back to a full-web search or spending another paid call.
    case 'SiteNoResults':
      return '元宝搜索在限定站点内没有命中（本次已计费）。多域名 Site 属于官方未文档化用法，请核对精确主机名（根域名与 www 主机名不同）、确认档位支持 Site，或清空域名列表退回全网检索；为避免重复计费，本次不会自动改全网检索或重试'
    case 'InternalError': return '元宝搜索服务内部错误，请稍后重试'
    default: return `元宝搜索返回错误 ${code}${message ? `：${message}` : ''}`
  }
}

interface WsaApiResponse {
  Response?: {
    Pages?: unknown
    Error?: { Code?: unknown; Message?: unknown }
    RequestId?: unknown
    Msg?: unknown
  }
  Error?: { Code?: unknown; Message?: unknown }
}

/** Clean the phase-one keyword; keep case, spaces and CJK/Japanese text intact. */
export function buildWsaQuery(keyword: string): string {
  return keyword.trim().replace(/\s+/g, ' ').slice(0, MAX_QUERY)
}

/**
 * One POST to SearchPro using the shared phase-one keyword. `site` is the
 * already-normalized `a.com|b.co.jp` allowlist from buildWsaSite(); when absent
 * the request stays a full-web search. Business errors arrive with HTTP 200 in
 * `Response.Error`, so they are checked *before* parsing `Pages`; otherwise a
 * bad key would look like a successful search with zero results.
 */
export async function searchWsa(
  keyword: string,
  apiKey: string,
  site?: string,
  signal?: AbortSignal
): Promise<WsaHit[]> {
  throwIfAborted(signal)
  const key = apiKey.trim()
  if (!key) throw new WsaClientError('请先在设置的「元宝搜索 (WSA)」分区配置服务 API Key', 'missing_key')

  const query = buildWsaQuery(keyword)
  // Defense in depth: the orchestrator already skips empty keywords.
  if (!query) throw new WsaClientError('元宝搜索缺少可用关键词，已跳过付费请求', 'business')
  const siteHosts = site ? site.split('|') : []
  const startedAt = Date.now()
  logger.debug('wsa.client', 'search start', { query, cnt: WSA_CNT, site: site ?? null, siteCount: siteHosts.length })

  let response: Response
  try {
    // The API KEY travels only in the header: throttledFetch logs the full URL.
    response = await throttledFetch(WSA_DOMAIN, WSA_SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        Query: query,
        Cnt: WSA_CNT,
        ...(site ? { Site: site } : {})
      }),
      ...(signal ? { signal } : {})
    }, WSA_THROTTLE)
  } catch (err) {
    throwIfAborted(signal)
    logger.warn('wsa.client', 'search request failed', { error: errorMessage(err) })
    throw new WsaClientError(`元宝搜索请求失败：${errorMessage(err)}`, 'network')
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => 'Unknown error')
    logger.warn('wsa.client', 'search http error', { status: response.status, detail: detail.slice(0, 200) })
    throw new WsaClientError(`元宝搜索 API ${response.status}：${detail.slice(0, 200)}`, 'http', String(response.status))
  }

  let data: WsaApiResponse
  try {
    data = await response.json() as WsaApiResponse
  } catch (err) {
    throwIfAborted(signal)
    throw new WsaClientError('元宝搜索返回的 JSON 无法解析', 'invalid_response')
  }

  const payload = data?.Response ?? {}
  const failure = payload.Error ?? data?.Error
  if (failure && typeof failure === 'object') {
    const code = typeof failure.Code === 'string' ? failure.Code : 'Unknown'
    const message = typeof failure.Message === 'string' ? failure.Message : ''
    logger.warn('wsa.client', 'search business error', {
      code,
      requestId: str(payload.RequestId, MAX_SHORT),
      site: site ?? null,
      siteCount: siteHosts.length
    })
    throw new WsaClientError(businessMessage(code, message, site), 'business', code)
  }

  const parsed = parseWsaPages(payload.Pages)
  // Safety net for the undocumented multi-domain Site usage: the API may ignore
  // it and still return unrelated hosts. filteredCount distinguishes that from
  // a genuine zero-hit site-restricted search.
  const hits = site ? parsed.filter(hit => isHostAllowed(hit.url, siteHosts)) : parsed
  const filteredCount = parsed.length - hits.length
  const requestId = str(payload.RequestId, MAX_SHORT)
  logger.debug('wsa.client', 'search complete', {
    pageCount: parsed.length,
    kept: hits.length,
    filteredCount,
    site: site ?? null,
    siteCount: siteHosts.length,
    durationMs: Date.now() - startedAt,
    requestId
  })
  if (site && hits.length === 0) {
    logger.warn('wsa.client', 'site-limited search returned no pages', {
      query,
      site,
      siteCount: siteHosts.length,
      pageCount: parsed.length,
      filteredCount,
      requestId,
      hint: 'Site may be ignored or unsupported; check exact hostnames or clear the site list'
    })
    throw new WsaClientError(businessMessage('SiteNoResults', '', site), 'business', 'SiteNoResults')
  }
  return hits
}

import {
  Agent,
  MaxTurnsExceededError,
  ModelBehaviorError,
  OpenAIProvider,
  Runner,
  ToolCallError,
  tool
} from '@openai/agents'
import type { JsonSchemaDefinition, RunContext } from '@openai/agents'
import OpenAI from 'openai'
import type { LLMSettings } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { createAbortError, isTimeoutError, throwIfAborted, withTimeout } from '../browser/abort'
import { logger } from '../logger'
import { searchWsa, WsaClientError, type WsaHit } from './client'
import { buildWsaEvidence, normalizeWsaExtraction, WSA_MIN_CONFIDENCE, type WsaExtraction } from './extract'

/** SearchPro calls in ONE agent run: the seed counts as 1, plus at most 2 refinements. */
export const MAX_AGENT_SEARCHES = 3
export const MAX_AGENT_TURNS = 6
const AGENT_TIMEOUT_MS = 180_000
const MODEL_TIMEOUT_MS = 60_000
const TOOL_EVIDENCE_CONTENT = 1200
const INPUT_EVIDENCE_CONTENT = 1500

/** Structural subset of the SDK's ToolCallDetails (not re-exported by @openai/agents). */
interface ToolCallSignal { signal?: AbortSignal }

export interface YuanbaoAgentOptions {
  /** Probe runs are one seed + one judgement; search_web is refused. */
  allowRefinements?: boolean
}

export interface YuanbaoAgentContext {
  apiKey: string
  signal?: AbortSignal
  /** Single hostname used by every search in this run. */
  site?: string
  /** A site-restriction failure stops further paid refinements in this run. */
  siteFailure?: WsaClientError
  /** Accumulated, URL-deduplicated evidence. Indices are global and stable. */
  hits: WsaHit[]
  searchCount: number
  allowRefinements: boolean
  lastError?: WsaClientError
}

export interface YuanbaoAgentResult {
  extraction: WsaExtraction
  hits: WsaHit[]
}

/** OpenAI clients append `/chat/completions` themselves; `LLMClient` also accepts a complete endpoint. */
export function normalizeAgentBaseUrl(apiBaseUrl: string): string {
  return apiBaseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '')
}

export function isOfficialOpenAIEndpoint(apiBaseUrl: string): boolean {
  try {
    return new URL(apiBaseUrl.trim()).hostname.toLowerCase() === 'api.openai.com'
  } catch {
    return false
  }
}

/**
 * The SDK sends `response_format: json_schema` on every turn when `outputType`
 * is a schema. Many OpenAI-compatible endpoints only implement `json_object`,
 * or reject it together with `tools`. Rewrite that field for those hosts and
 * keep the non-standard `reasoning_effort: no_think` used by the old extraction
 * path; `finalOutput` is still parsed as JSON and checked by
 * normalizeWsaExtraction.
 */
export function createCompatibleFetch(apiBaseUrl: string): typeof fetch {
  if (isOfficialOpenAIEndpoint(apiBaseUrl)) return fetch
  return (input, init) => {
    if (typeof init?.body !== 'string') return fetch(input, init)
    try {
      const body = JSON.parse(init.body) as Record<string, unknown>
      const format = body.response_format
      let changed = false
      if (format && typeof format === 'object' && !Array.isArray(format) &&
          (format as Record<string, unknown>).type === 'json_schema') {
        body.response_format = { type: 'json_object' }
        changed = true
      }
      if (body.reasoning_effort === undefined) {
        body.reasoning_effort = 'no_think'
        changed = true
      }
      if (changed) return fetch(input, { ...init, body: JSON.stringify(body) })
    } catch {
      // Non-JSON bodies are left untouched.
    }
    return fetch(input, init)
  }
}

/**
 * A raw, non-strict JSON Schema keeps `response_format` and the tool definition
 * acceptable to OpenAI-compatible providers that do not implement strict mode.
 * `finalOutput` is parsed but unvalidated, so `normalizeWsaExtraction` stays the
 * real contract.
 */
const OUTPUT_SCHEMA: JsonSchemaDefinition = {
  type: 'json_schema',
  name: 'yuanbao_cd_release',
  strict: false,
  schema: {
    type: 'object',
    properties: {
      found: { type: 'boolean', description: 'True only when "items" has at least one high-confidence product.' },
      items: {
        type: 'array',
        description: `Every high-confidence product (confidence >= ${WSA_MIN_CONFIDENCE}), highest confidence first; [] when none.`,
        items: {
          type: 'object',
          properties: {
            name: { type: ['string', 'null'], description: 'Album title or null.' },
            artist: { type: ['string', 'null'], description: 'Artist name or null.' },
            details: {
              type: ['object', 'null'],
              properties: {
                label: { type: ['string', 'null'] },
                format: { type: ['string', 'null'] },
                country: { type: ['string', 'null'] },
                released: { type: ['string', 'null'] },
                genre: { type: ['string', 'null'] }
              }
            },
            priceMin: { type: ['number', 'null'], description: 'Lowest price in the ORIGINAL currency, or null.' },
            priceMax: { type: ['number', 'null'], description: 'Highest price in the ORIGINAL currency, or null.' },
            currency: { type: ['string', 'null'], description: 'One of JPY | CNY | USD | EUR | GBP, or null.' },
            link: { type: ['string', 'null'], description: 'Verbatim url of the [i] evidence block this product came from.' },
            coverUrl: { type: ['string', 'null'], description: 'http/https image URL, or null.' },
            evidenceIndex: { type: 'integer', description: 'One of the numbered [i] evidence blocks.' },
            confidence: {
              type: 'number',
              minimum: 0,
              maximum: 1,
              description: `0..1 confidence; only >= ${WSA_MIN_CONFIDENCE} may be listed; the host re-checks it.`
            }
          },
          required: ['name', 'artist', 'details', 'priceMin', 'priceMax', 'currency', 'link', 'coverUrl', 'evidenceIndex', 'confidence'],
          additionalProperties: true
        }
      }
    },
    required: ['found', 'items'],
    additionalProperties: true
  }
}

function buildInstructions(site?: string, allowRefinements = true): string {
  const searchRule = allowRefinements
    ? '- If the evidence is weak or ambiguous, call search_web with a BETTER query: quote the exact album title, add the catalog number, add "CD", label, release year, or a relevant site/language. Never repeat an identical query. At most 2 additional searches are available in this run; call it only when it can change the answer.'
    : '- This is a single-site probe run: search_web is disabled. Conclude from the existing evidence only; a separate final run may refine the query.'
  const siteRule = site
    ? '\n- All searches are restricted to one configured Japanese CD site; do not add "site:" operators or other domains to the query.'
    : ''
  return `You identify EVERY high-confidence CD product from web-search evidence and return structured metadata for each one in "items".
- The Catalog Number is BOTH the SearchPro search query (the search term that produced this evidence) and the primary disambiguation key. There is no separate artist/album keyword from an earlier search; treat the catalog number as the query.
- Cross-check the evidence: name, artist, and ideally the catalog number must point at the SAME release. When several releases match, prefer the one whose evidence mentions the catalog number. General web results often omit the catalog number, so do not require it, but never accept a different release just because the album title looks similar.
- The number of results is not limited: different product pages or different shops selling the same edition each get their own "items" entry with their own [i], price and currency. Do not force yourself to pick a single product, and never reuse one [i] for two entries.
- Give each entry a "confidence" NUMBER in [0, 1] (not a string or a percentage): 0.9-1.0 when the evidence states the catalog number and name/artist/format agree; ${WSA_MIN_CONFIDENCE}-0.9 when name + artist + CD/format strongly match but the evidence omits the catalog number. Omit anything below ${WSA_MIN_CONFIDENCE}: mere title similarity, a different release or reissue, a blog/aggregator, an untrustworthy price/currency, or contradictory evidence. Only list products with confidence >= ${WSA_MIN_CONFIDENCE}; do not inflate every score to 1.0. The host re-checks this same fixed threshold and discards low-confidence entries.
${searchRule}
- Use ONLY the numbered evidence blocks. Evidence indices are global and stable; [i] maps directly to "evidenceIndex". "link" must be copied verbatim from that block's url. Never invent fields, prices, a currency, an URL, or an image URL.
- "name", "artist" and the five detail fields come from evidence only: normalize country/genre to English, format to Discogs style ("CD, Album"), released to an ISO date or year; use null when unclear. Do not copy the search query (catalog number) into these fields unless evidence supports it.
- "priceMin"/"priceMax" are numbers in the ORIGINAL currency (no symbols, no commas). "currency" must be one of JPY | CNY | USD | EUR | GBP. Set all three to null when no believable price appears; never guess a currency from the site's domain and never convert currencies.
- "coverUrl" must be an http/https image URL or null.
- Set "found" to true if and only if "items" is non-empty. When no product qualifies, output found=false and items=[] (do not pad the list with a low-confidence product).
- Produce the final structured output directly; do not explain yourself.${siteRule}`
}

function hitKey(hit: WsaHit): string {
  return hit.url ?? (hit.title ? `title:${hit.title}|${hit.site ?? ''}` : '')
}

function appendHits(hits: WsaHit[], added: readonly WsaHit[]): WsaHit[] {
  const seen = new Set(hits.map(hitKey).filter(Boolean))
  const fresh: WsaHit[] = []
  for (const hit of added) {
    const key = hitKey(hit)
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    fresh.push(hit)
    hits.push(hit)
  }
  return fresh
}

function contextOf(runContext?: RunContext<YuanbaoAgentContext>): YuanbaoAgentContext | undefined {
  return runContext?.context
}

/** Model-visible tool failures; the classified original is kept for the entry point. */
function searchErrorFunction(runContext: RunContext<YuanbaoAgentContext>, error: unknown): string {
  const ctx = contextOf(runContext)
  if (error instanceof WsaClientError) {
    if (ctx) {
      ctx.lastError = error
      if (ctx.site && error.code === 'InvalidParameter') {
        ctx.siteFailure = error
      }
    }
    return `search_web failed: ${error.message}. Try a different query or conclude from the existing evidence.`
  }
  return `search_web failed: ${errorMessage(error)}. Try a different query or conclude from the existing evidence.`
}

const searchWebTool = tool({
  name: 'search_web',
  description: 'Run one additional SearchPro web search with a refined query and return newly found numbered evidence. Limited use: only when the current evidence cannot identify the release. Disabled during single-site probe runs.',
  strict: false,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'The refined web search query. Keep it short and specific.' },
      reason: { type: 'string', description: 'Briefly why the current evidence is insufficient.' }
    },
    required: ['query'],
    additionalProperties: true
  },
  errorFunction: searchErrorFunction,
  async execute(input: unknown, runContext?: RunContext<YuanbaoAgentContext>, details?: ToolCallSignal) {
    const ctx = contextOf(runContext)
    if (!ctx) throw new WsaClientError('元宝搜索 Agent 缺少运行上下文', 'llm')
    throwIfAborted(ctx.signal)
    throwIfAborted(details?.signal)
    const args = input && typeof input === 'object' && !Array.isArray(input)
      ? input as Record<string, unknown>
      : {}
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return 'Invalid search_web call: "query" must be a non-empty string.'
    if (!ctx.allowRefinements) {
      return 'search_web is disabled in this probe run. Conclude from the existing evidence; refinements happen only in the final orchestration.'
    }
    if (ctx.searchCount >= MAX_AGENT_SEARCHES) {
      return `Search budget exhausted (${MAX_AGENT_SEARCHES} SearchPro calls in total). Conclude from the existing evidence.`
    }
    // Never spend another paid call after a Site restriction failure.
    if (ctx.siteFailure) {
      return `search_web is disabled after a Site restriction failure: ${ctx.siteFailure.message} Conclude from the existing evidence.`
    }
    // Increment before the await so parallel tool calls can never exceed the cap.
    ctx.searchCount++
    const hits = await searchWsa(query, ctx.apiKey, ctx.site, details?.signal ?? ctx.signal)
    const start = ctx.hits.length
    const fresh = appendHits(ctx.hits, hits)
    logger.debug('wsa.agent', 'refinement search', {
      query: query.slice(0, 80),
      searchCount: ctx.searchCount,
      added: fresh.length,
      total: ctx.hits.length,
      site: ctx.site ?? null
    })
    if (fresh.length === 0) {
      return `Query "${query}" returned no new evidence. ${ctx.hits.length} evidence blocks remain available.`
    }
    return `New evidence from query "${query}" (global indices [${start}]..[${ctx.hits.length - 1}]):\n\n` +
      buildWsaEvidence(fresh, TOOL_EVIDENCE_CONTENT, start) +
      `\n\nUse these [i] indices in evidenceIndex, copy link verbatim, and score confidence for items.`
  }
})

function buildAgentInput(catalogNumber: string, keyword: string, hits: readonly WsaHit[], site?: string): string {
  return `Catalog Number (SearchPro query and primary disambiguation key): ${catalogNumber}
Search query (catalog number): ${keyword}
Site restriction (single hostname, applies to every search in this run): ${site ?? 'none (full web)'}

Current evidence (SearchPro results):
${buildWsaEvidence(hits, INPUT_EVIDENCE_CONTENT) || '(no evidence yet; call search_web with a refined query)'}

Identify the single CD release described by this evidence, then list EVERY high-confidence product it supports as "items", sorted by "confidence" descending, with confidence in [0, 1] and only >= ${WSA_MIN_CONFIDENCE}. Copy "link" verbatim from its numbered evidence block and set "evidenceIndex" to that [i]. Set found=false and items=[] when no product qualifies.`
}

function unwrapAgentError(err: unknown, ctx: YuanbaoAgentContext): unknown {
  if (err instanceof ToolCallError) {
    // ToolCallError carries a string message; the original classified error is in the context.
    return ctx.lastError ?? err
  }
  return err
}

function mapAgentError(err: unknown, ctx: YuanbaoAgentContext, signal?: AbortSignal): Error {
  if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) return createAbortError()
  const error = unwrapAgentError(err, ctx)
  if (error instanceof WsaClientError) return error
  // Without any evidence a classified service error is more actionable than an agent-loop error.
  if (ctx.hits.length === 0 && ctx.lastError) return ctx.lastError
  if (error instanceof MaxTurnsExceededError || error instanceof ModelBehaviorError) {
    return new WsaClientError('元宝搜索 AI 编排未能产出有效结构化结论，请检查「LLM 配置」里的模型是否支持工具调用与 JSON 输出', 'agent')
  }
  if (isTimeoutError(error)) {
    return new WsaClientError('元宝搜索 Agent 运行超时，请稍后重试', 'network')
  }
  return new WsaClientError(`元宝搜索 Agent 运行失败：${errorMessage(error)}`, 'agent')
}

/**
 * Run a bounded agent loop over the initial SearchPro evidence. The first search
 * is done by the caller; probe runs (allowRefinements: false) only judge the
 * evidence, while the final run may add at most MAX_AGENT_SEARCHES - 1
 * refinement searches before producing one structured final output.
 */
export async function runYuanbaoAgent(
  catalogNumber: string,
  keyword: string,
  initialHits: readonly WsaHit[],
  llm: LLMSettings | undefined,
  apiKey: string,
  site?: string,
  signal?: AbortSignal,
  options: YuanbaoAgentOptions = {}
): Promise<YuanbaoAgentResult> {
  throwIfAborted(signal)
  if (!llm?.apiKey || !llm.apiBaseUrl || !llm.model) {
    throw new WsaClientError('请先在「LLM 配置」中填好 API Base URL、API Key 与 Model', 'missing_llm')
  }
  const allowRefinements = options.allowRefinements !== false
  const ctx: YuanbaoAgentContext = {
    apiKey,
    signal,
    site,
    siteFailure: undefined,
    hits: [...initialHits],
    searchCount: 1,
    allowRefinements,
    lastError: undefined
  }
  const client = new OpenAI({
    apiKey: llm.apiKey,
    baseURL: normalizeAgentBaseUrl(llm.apiBaseUrl),
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: 0,
    fetch: createCompatibleFetch(llm.apiBaseUrl)
  })
  const provider = new OpenAIProvider({ openAIClient: client, useResponses: false })
  const runner = new Runner({
    modelProvider: provider,
    tracingDisabled: true,
    traceIncludeSensitiveData: false,
    modelSettings: {
      temperature: 0,
      timeoutMs: MODEL_TIMEOUT_MS,
      toolChoice: 'auto',
      parallelToolCalls: false
    }
  })
  const agent = new Agent<YuanbaoAgentContext, JsonSchemaDefinition>({
    name: 'Yuanbao CD release identifier',
    instructions: buildInstructions(site, allowRefinements),
    model: llm.model,
    tools: [searchWebTool],
    outputType: OUTPUT_SCHEMA
  })
  const startedAt = Date.now()
  logger.debug('wsa.agent', 'run start', {
    model: llm.model,
    initialHits: initialHits.length,
    site: site ?? null,
    siteCount: site ? 1 : 0,
    allowRefinements
  })
  try {
    const result = await withTimeout(
      runSignal => runner.run(agent, buildAgentInput(catalogNumber, keyword, ctx.hits, site), {
        context: ctx,
        maxTurns: MAX_AGENT_TURNS,
        signal: runSignal
      }),
      AGENT_TIMEOUT_MS,
      '元宝搜索 Agent 运行超时',
      signal
    )
    const extraction = normalizeWsaExtraction(result.finalOutput, ctx.hits)
    if (!extraction) {
      throw new WsaClientError('元宝搜索 Agent 的结构化结果无法解析，请检查模型配置或稍后重试', 'llm')
    }
    // Do not turn a classified, retryable service failure into a cached not_found.
    // A successful conclusion still wins even if one refinement search failed.
    if (!extraction.found && (ctx.siteFailure ?? ctx.lastError)) throw ctx.siteFailure ?? ctx.lastError
    logger.debug('wsa.agent', 'run complete', {
      found: extraction.found,
      items: extraction.items.length,
      searches: ctx.searchCount,
      hits: ctx.hits.length,
      requests: result.state?.usage?.requests,
      durationMs: Date.now() - startedAt
    })
    return { extraction, hits: ctx.hits }
  } catch (err) {
    throwIfAborted(signal)
    const error = mapAgentError(err, ctx, signal)
    logger.warn('wsa.agent', 'run failed', {
      searches: ctx.searchCount,
      hits: ctx.hits.length,
      error: errorMessage(error),
      durationMs: Date.now() - startedAt
    })
    throw error
  } finally {
    await provider.close().catch(closeError => {
      logger.debug('wsa.agent', 'provider close failed', { error: errorMessage(closeError) })
    })
  }
}

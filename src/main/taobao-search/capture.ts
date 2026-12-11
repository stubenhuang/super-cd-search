import type { WebContents } from 'electron'
import {
  TAOBAO_RISK_MARKERS,
  detectRiskSignal,
  matchCaptureRule,
  type CaptureResponseMeta,
  type RiskKind,
  type TaobaoCaptureRule
} from '../../shared/taobao-search'
import { cdp, debuggerOf, ensureAttached, type DebuggerLike } from './cdp'
import { abortableDelay, throwIfAborted } from '../browser/abort'
import { describeBodyShape } from './items'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'

const MAX_CAPTURE_BODIES = 80
const MAX_BODY_CHARS = 2_000_000
const BODY_RETRY_DELAY_MS = 250
/** Fail fast on a view whose page target is not ready (20s was a full stall). */
const ENABLE_TIMEOUT_MS = 5_000
const ENABLE_METHODS = ['Network.enable', 'Page.enable', 'Runtime.enable', 'DOM.enable'] as const
const REQUIRED_ENABLES: readonly string[] = ['Network.enable', 'Page.enable']

export interface ResponseMeta extends CaptureResponseMeta {
  requestId: string
  headers: Record<string, string>
}

export interface CaptureRequest<T> {
  parse: (body: string, meta: ResponseMeta) => T[]
  /** Resolve as soon as enough usable rows have arrived. */
  settle?: (items: readonly T[], elapsedMs: number) => boolean
  /** App-wide row cap across every matched response; undefined leaves it uncapped. */
  maxItems?: number
  timeoutMs: number
}

export interface CaptureOutcome<T> {
  items: T[]
  matched: number
  responses: number
  diagnostics: string
}

export interface NetworkCapture {
  /** Idempotent: attach the debugger listener and enable CDP agents. */
  attach(): Promise<boolean>
  /** Re-enable CDP agents on a fresh page target after navigation. */
  refresh(): Promise<boolean>
  /** Accept result rows only after the 拍立淘 search was actually submitted. */
  arm(): void
  /** Mark the current target stale so the next attach()/refresh() re-enables. */
  invalidate(): void
  detach(): void
  capture<T>(req: CaptureRequest<T>, work: () => Promise<void>, signal?: AbortSignal): Promise<CaptureOutcome<T>>
  onRisk?: (kind: RiskKind, meta: ResponseMeta) => void
  onNormalResponse?: (meta: ResponseMeta) => void
}

interface ActiveCapture {
  settle: CaptureRequest<unknown>['settle']
  push: (body: string, meta: ResponseMeta, rule: TaobaoCaptureRule) => void
  startedAt: number
  resolve: () => void
}

interface CdpResponseBody {
  body?: string
  base64Encoded?: boolean
}

function hostAndPath(raw: string): string {
  // The 拍立淘 page uploads the injected image as a data: URL; never put its
  // base64 payload into diagnostics.
  if (raw.startsWith('data:')) {
    const semi = raw.indexOf(';')
    return `data:${raw.slice(5, semi > 5 ? semi : 30)}`
  }
  try {
    const url = new URL(raw)
    return `${url.hostname}${url.pathname}`
  } catch {
    return 'invalid'
  }
}

function topLevelKeys(body: string): string[] {
  try {
    const parsed: unknown = JSON.parse(body)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    return Object.keys(parsed as Record<string, unknown>).slice(0, 20)
  } catch {
    return []
  }
}

/**
 * Protocol-level 拍立淘 result capture. `Network.responseReceived` only records
 * metadata: response bodies are fetched on `Network.loadingFinished`, when
 * `Network.getResponseBody` is actually ready. Nothing is parsed from the DOM.
 */
export function createNetworkCapture(wc: WebContents, tag: string): NetworkCapture {
  const dbg = debuggerOf(wc)
  const metas = new Map<string, ResponseMeta>()
  let listener: ((...args: unknown[]) => void) | null = null
  let active: ActiveCapture | null = null
  let responses = 0
  let bodies = 0
  let bytes = 0
  let markerHits = 0
  const hosts = new Set<string>()
  const paths = new Set<string>()
  const keys = new Set<string>()
  const interesting = new Set<string>()
  const typeCounts: Record<string, number> = {}
  // A freshly created WebContentsView has no page target yet: CDP `*.enable`
  // commands hang until the first navigation completes. Navigation replaces the
  // target, so the agents must be enabled again on every fresh page.
  let generation = 0
  let enabledGeneration = -1
  let armed = false

  async function enableAgents(): Promise<boolean> {
    if (!dbg || !ensureAttached(dbg)) {
      logger.warn(tag, 'debugger unavailable; network capture disabled')
      return false
    }
    for (const method of ENABLE_METHODS) {
      try {
        await cdp(dbg, method, undefined, undefined, ENABLE_TIMEOUT_MS)
      } catch (err) {
        logger.warn(tag, 'CDP enable failed', { method, error: errorMessage(err) })
        // Network/Page are required for capture and file-chooser interception.
        // A failure here means the target is not usable yet; let the caller
        // retry from a clean attach instead of silently running half-enabled.
        if (REQUIRED_ENABLES.includes(method)) return false
      }
    }
    enabledGeneration = generation
    return true
  }

  const api: NetworkCapture = {
    attach: async () => {
      if (!dbg || !ensureAttached(dbg)) {
        logger.warn(tag, 'debugger unavailable; network capture disabled')
        return false
      }
      if (!listener) {
        listener = (...args: unknown[]) => {
          const method = String(args[1] ?? '')
          const params = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as Record<string, unknown>
          const sessionId = typeof args[3] === 'string' && args[3] ? args[3] : undefined
          if (method === 'Network.responseReceived') onResponseReceived(params)
          else if (method === 'Network.loadingFinished') void onLoadingFinished(params, sessionId)
        }
        dbg.on('message', listener)
      }
      if (enabledGeneration === generation) return true
      return enableAgents()
    },
    refresh: () => enableAgents(),
    arm: () => { armed = true },
    invalidate: () => {
      generation++
      metas.clear()
    },
    detach: () => {
      if (dbg && listener) dbg.removeListener('message', listener)
      listener = null
      active = null
      armed = false
      enabledGeneration = -1
      metas.clear()
    },
    capture: async <T>(req: CaptureRequest<T>, work: () => Promise<void>, signal?: AbortSignal) => {
      throwIfAborted(signal)
      const attached = await api.attach()
      if (!attached) throw new Error('淘宝搜索视图的调试通道不可用')
      responses = 0
      bodies = 0
      bytes = 0
      markerHits = 0
      armed = false
      metas.clear()
      hosts.clear()
      paths.clear()
      keys.clear()
      interesting.clear()
      for (const key of Object.keys(typeCounts)) delete typeCounts[key]
      const items: T[] = []
      const cap = req.maxItems ?? Infinity
      let settleResolve: (() => void) | null = null
      const settled = new Promise<void>(resolve => { settleResolve = resolve })
      const startedAt = Date.now()
      active = {
        settle: req.settle as CaptureRequest<unknown>['settle'],
        startedAt,
        resolve: () => {
          if (settleResolve) settleResolve()
          active = null
        },
        push: (body, meta, rule) => {
          if (!armed) {
            // Homepage recommendation feeds use the same mtop API as the
            // 拍立淘 results; only accept rows after the submit click.
            logger.debug(tag, 'ignoring pre-submit response', { location: hostAndPath(meta.url) })
            return
          }
          try {
            const rows = req.parse(body, meta)
            let kept = 0
            for (const row of rows) {
              if (items.length >= cap) break
              items.push(row)
              kept++
            }
            if (rows.length === 0) {
              logger.debug(tag, 'matched body has no item rows', {
                location: hostAndPath(meta.url), shape: describeBodyShape(body)
              })
            } else {
              logger.debug(tag, 'matched response', {
                location: hostAndPath(meta.url), type: meta.type, rule: rule.id,
                rows: rows.length, kept, shape: describeBodyShape(body)
              })
            }
            // A JS bundle whose URL happens to contain `imgsearch` must not
            // count as a recovered Taobao result response.
            if (rows.length > 0) api.onNormalResponse?.(meta)
            if (items.length >= cap || req.settle?.(items, Date.now() - startedAt)) active?.resolve()
          } catch (err) {
            logger.warn(tag, 'response parse failed', { host: hostAndPath(meta.url), error: errorMessage(err) })
          }
        }
      }
      let workError: unknown = null
      const workPromise = work().catch(err => { workError = err })
      // settle() is elapsed-based too, so it must run even when no response
      // body ever matched (otherwise the caller waits the full timeout).
      const settlePoll = setInterval(() => {
        if (items.length >= cap || active?.settle?.(items, Date.now() - startedAt)) active?.resolve()
      }, 1000)
      try {
        await Promise.race([settled, abortableDelay(req.timeoutMs, signal)])
      } finally {
        clearInterval(settlePoll)
        active = null
      }
      if (workError && items.length === 0) throw workError
      const diagnostics = [
        `responses=${responses}`,
        `bodies=${bodies}`,
        `matched=${items.length}`,
        `cap=${Number.isFinite(cap) ? cap : 0}`,
        `markerHits=${markerHits}`,
        `bytes=${bytes}`,
        `hosts=${[...hosts].slice(0, 8).join(',')}`,
        `keys=${[...keys].slice(0, 12).join(',')}`,
        `types=${JSON.stringify(typeCounts)}`,
        `interesting=${[...interesting].slice(0, 20).join(',')}`
      ].join(' ')
      if (items.length === 0) {
        logger.warn(tag, 'no matching response', {
          diagnostics, paths: [...paths].slice(0, 8)
        })
      } else {
        logger.debug(tag, 'captured results', { diagnostics })
      }
      const interestingList = [...interesting].slice(0, 60)
      for (let i = 0; i < interestingList.length; i += 10) {
        logger.debug(tag, 'interesting paths', { paths: interestingList.slice(i, i + 10).map(p => p.slice(0, 160)) })
      }
      return { items, matched: items.length, responses, diagnostics }
    }
  }

  function onResponseReceived(params: Record<string, unknown>): void {
    const requestId = String(params.requestId ?? '')
    const response = (params.response && typeof params.response === 'object'
      ? params.response : {}) as Record<string, unknown>
    const headers: Record<string, string> = {}
    const rawHeaders = response.headers
    if (rawHeaders && typeof rawHeaders === 'object') {
      for (const [key, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
        headers[key.toLowerCase()] = String(value ?? '')
      }
    }
    const url = String(response.url ?? '')
    const meta: ResponseMeta = {
      requestId,
      url,
      status: Number(response.status ?? 0),
      mimeType: String(response.mimeType ?? ''),
      type: String(params.type ?? ''),
      headers
    }
    if (!requestId) return
    responses++
    metas.set(requestId, meta)
    const location = hostAndPath(url)
    hosts.add(location.split('/')[0] ?? '')
    paths.add(location)
    typeCounts[meta.type || 'unknown'] = (typeCounts[meta.type || 'unknown'] ?? 0) + 1
    // Query strings can carry mtop `sign`/`appKey`; keep host+pathname only.
    if (meta.type === 'XHR' || meta.type === 'Fetch' || /mtop|imgsearch|itemlist|h5api|upload|pailitao/i.test(url)) {
      interesting.add(location)
    }
    const kind = detectRiskSignal({ url, headers })
    if (kind) {
      markerHits++
      api.onRisk?.(kind, meta)
    }
  }

  async function onLoadingFinished(params: Record<string, unknown>, sessionId?: string): Promise<void> {
    if (!dbg || bodies >= MAX_CAPTURE_BODIES) return
    const requestId = String(params.requestId ?? '')
    const meta = metas.get(requestId)
    if (!meta) return
    metas.delete(requestId)
    // Static JS/CSS/fonts used to consume the whole body budget before the
    // 拍立淘 XHR arrived. Only XHR/Fetch, JSON and mtop-ish URLs are worth a
    // getResponseBody call; JSONP scripts are admitted by their URL hint.
    const xhr = meta.type === 'XHR' || meta.type === 'Fetch'
    const jsonMime = /json|text\/plain/i.test(meta.mimeType)
    const apiHint = /mtop|imgsearch|itemlist|h5api|pailitao|\.json/i.test(meta.url)
    if (!xhr && !jsonMime && !apiHint) return
    let result: CdpResponseBody | null = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        result = await cdp(dbg, 'Network.getResponseBody', { requestId }, sessionId) as CdpResponseBody | null
        break
      } catch (err) {
        if (attempt === 0) {
          try { await abortableDelay(BODY_RETRY_DELAY_MS) } catch { return }
          continue
        }
        logger.debug('taobao.capture', 'response body unavailable', { requestId, error: errorMessage(err) })
        return
      }
    }
    if (!result || typeof result.body !== 'string') return
    bodies++
    const body = (result.base64Encoded
      ? Buffer.from(result.body, 'base64').toString('utf8')
      : result.body).slice(0, MAX_BODY_CHARS)
    bytes += body.length
    for (const key of topLevelKeys(body)) keys.add(key)
    if (TAOBAO_RISK_MARKERS.some(marker => body.includes(marker))) markerHits++
    const risk = detectRiskSignal({ url: '', body })
    if (risk) {
      api.onRisk?.(risk, meta)
      return
    }
    const rule = matchCaptureRule(meta, body)
    if (rule) active?.push(body, meta, rule)
    else if (apiHint || xhr) {
      logger.debug(tag, 'candidate body shape', {
        location: hostAndPath(meta.url), type: meta.type, shape: describeBodyShape(body)
      })
    }
  }

  return api
}

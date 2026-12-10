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
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'

const MAX_CAPTURE_BODIES = 40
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
  // A freshly created WebContentsView has no page target yet: CDP `*.enable`
  // commands hang until the first navigation completes. Navigation replaces the
  // target, so the agents must be enabled again on every fresh page.
  let generation = 0
  let enabledGeneration = -1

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
    invalidate: () => {
      generation++
      metas.clear()
    },
    detach: () => {
      if (dbg && listener) dbg.removeListener('message', listener)
      listener = null
      active = null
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
      metas.clear()
      hosts.clear()
      paths.clear()
      keys.clear()
      const items: T[] = []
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
        push: (body, meta, _rule) => {
          try {
            const rows = req.parse(body, meta)
            for (const row of rows) items.push(row)
            // A JS bundle whose URL happens to contain `imgsearch` must not
            // count as a recovered Taobao result response.
            if (rows.length > 0) api.onNormalResponse?.(meta)
            if (req.settle?.(items, Date.now() - startedAt)) active?.resolve()
          } catch (err) {
            logger.warn(tag, 'response parse failed', { host: hostAndPath(meta.url), error: errorMessage(err) })
          }
        }
      }
      let workError: unknown = null
      const workPromise = work().catch(err => { workError = err })
      try {
        await Promise.race([settled, abortableDelay(req.timeoutMs, signal)])
      } finally {
        active = null
      }
      if (workError && items.length === 0) throw workError
      const diagnostics = [
        `responses=${responses}`,
        `bodies=${bodies}`,
        `matched=${items.length}`,
        `markerHits=${markerHits}`,
        `bytes=${bytes}`,
        `hosts=${[...hosts].slice(0, 8).join(',')}`,
        `keys=${[...keys].slice(0, 12).join(',')}`
      ].join(' ')
      if (items.length === 0) {
        logger.warn(tag, 'no matching response', {
          diagnostics, paths: [...paths].slice(0, 8)
        })
      } else {
        logger.debug(tag, 'captured results', { diagnostics })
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
    hosts.add(hostAndPath(url).split('/')[0] ?? '')
    paths.add(hostAndPath(url))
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
    // Only JSON-ish responses can be a 拍立淘 result; skip images/fonts/html.
    const looksJson = /json|javascript|text/i.test(meta.mimeType) || /\.json|mtop|imgsearch|itemlist/i.test(meta.url)
    if (!looksJson) return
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
  }

  return api
}

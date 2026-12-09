import { HTTP_TEXT_HEADERS } from '../browser/headers'
import { throttledFetch, type ThrottleOptions } from '../throttle'

/** Bound untrusted page bodies before they reach a parser or the LLM prompt. */
export const MAX_HTTP_TEXT_CHARS = 120000

export interface HttpTextOptions {
  signal?: AbortSignal
  /** Per-source delay, timeout, queue key and 429 backoff schedule. */
  throttle: ThrottleOptions
  headers?: Record<string, string>
}

export interface HttpTextResult {
  text: string
  status: number
  finalUrl: string
}

/**
 * One plain-HTTP text fetch through the app's SOCKS session and domain queue.
 *
 * Status and body are handed back verbatim (capped): the resolver decides
 * whether a 404/rate-limit page is a verified no-match or an uncached error.
 * Never send credentials here — these are public product/catalog pages.
 */
export async function fetchHttpText(url: string, options: HttpTextOptions): Promise<HttpTextResult> {
  const domain = new URL(url).hostname
  const response = await throttledFetch(domain, url, {
    headers: { ...HTTP_TEXT_HEADERS, ...options.headers },
    redirect: 'follow',
    signal: options.signal
  }, options.throttle)
  const text = (await response.text()).slice(0, MAX_HTTP_TEXT_CHARS)
  return { text, status: response.status, finalUrl: response.url || url }
}

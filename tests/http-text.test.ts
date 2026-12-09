import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fetchHttpText, MAX_HTTP_TEXT_CHARS } from '../src/main/network/http-text'
import { HTTP_TEXT_HEADERS } from '../src/main/browser/headers'

const { mockThrottledFetch } = vi.hoisted(() => ({ mockThrottledFetch: vi.fn() }))

vi.mock('../src/main/throttle', () => ({ throttledFetch: mockThrottledFetch }))

const URL = 'https://www.cdjapan.co.jp/product/MAR-223629'
const throttle = { minDelay: 10, maxDelay: 20, timeoutMs: 5000, maxRetries: 2 }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('fetchHttpText', () => {
  it('uses the URL host as the throttle domain and forwards the throttle options', async () => {
    mockThrottledFetch.mockResolvedValue(new Response('<html>ok</html>', { status: 200 }))

    const result = await fetchHttpText(URL, { throttle })

    expect(mockThrottledFetch).toHaveBeenCalledWith(
      'www.cdjapan.co.jp',
      URL,
      expect.objectContaining({ redirect: 'follow' }),
      throttle
    )
    expect(result).toEqual({ text: '<html>ok</html>', status: 200, finalUrl: URL })
  })

  it('sends the shared plain-HTTP headers plus per-source overrides, never credentials', async () => {
    mockThrottledFetch.mockResolvedValue(new Response('ok', { status: 200 }))

    await fetchHttpText(URL, { throttle, headers: { Accept: 'application/xml' } })

    const [, , init] = mockThrottledFetch.mock.calls[0]
    expect(init.headers).toEqual({ ...HTTP_TEXT_HEADERS, Accept: 'application/xml' })
    expect(init.headers).not.toHaveProperty('Authorization')
    expect(init.headers).not.toHaveProperty('Cookie')
  })

  it('forwards the caller signal so queueing and backoff can be cancelled', async () => {
    mockThrottledFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const controller = new AbortController()

    await fetchHttpText(URL, { throttle, signal: controller.signal })

    expect(mockThrottledFetch.mock.calls[0][2].signal).toBe(controller.signal)
  })

  it('returns 404 bodies for the resolver to classify', async () => {
    mockThrottledFetch.mockResolvedValue(new Response('not found', { status: 404 }))

    const result = await fetchHttpText(URL, { throttle })

    expect(result.status).toBe(404)
    expect(result.text).toBe('not found')
  })

  it('caps untrusted bodies', async () => {
    mockThrottledFetch.mockResolvedValue(new Response('x'.repeat(MAX_HTTP_TEXT_CHARS + 100), { status: 200 }))

    const result = await fetchHttpText(URL, { throttle })

    expect(result.text).toHaveLength(MAX_HTTP_TEXT_CHARS)
  })

  it('falls back to the requested URL when the response has no final URL', async () => {
    mockThrottledFetch.mockResolvedValue(new Response('ok', { status: 200 }))

    const result = await fetchHttpText('https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22X-1%22', { throttle })

    expect(result.finalUrl).toContain('r.jina.ai')
  })

  it('propagates throttledFetch failures', async () => {
    mockThrottledFetch.mockRejectedValue(new Error('Rate limited'))

    await expect(fetchHttpText(URL, { throttle })).rejects.toThrow('Rate limited')
  })
})

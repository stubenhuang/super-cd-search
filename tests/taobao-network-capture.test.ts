import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { WebContents } from 'electron'

/**
 * Protocol-level 拍立淘 capture tests. The CDP fake mirrors
 * `tests/cover-injector.test.ts` (listener args are event, method, params,
 * sessionId), so the enable / responseReceived / loadingFinished /
 * getResponseBody chain is exercised without Electron.
 */

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/logger', () => ({ logger: mockLogger }))

import { createNetworkCapture, type ResponseMeta } from '../src/main/taobao-search/capture'
import { TAOBAO_RISK_CHANNEL } from '../src/shared/taobao-search'

interface BodyResult {
  body?: string
  base64Encoded?: boolean
}

interface FakeCdp {
  wc: WebContents
  dbg: {
    attach: ReturnType<typeof vi.fn>
    detach: ReturnType<typeof vi.fn>
    isAttached: ReturnType<typeof vi.fn>
    sendCommand: ReturnType<typeof vi.fn>
    on: ReturnType<typeof vi.fn>
    removeListener: ReturnType<typeof vi.fn>
  }
  listeners: Map<string, (...args: unknown[]) => void>
  emitMessage: (method: string, params: unknown, sessionId?: string) => void
  setBody: (requestId: string, result: BodyResult | Error | (() => BodyResult | Error)) => void
  commands: (method: string) => unknown[][]
}

/** Reusable structural DebuggerLike fake with a per-request body table. */
function fakeWebContents(): FakeCdp {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const bodies = new Map<string, BodyResult | Error | (() => BodyResult | Error)>()
  const dbg = {
    attach: vi.fn(),
    detach: vi.fn(),
    isAttached: vi.fn(() => true),
    sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Network.getResponseBody') {
        const entry = bodies.get(String(params?.requestId ?? ''))
        const value = typeof entry === 'function' ? entry() : entry
        if (value instanceof Error) throw value
        return value ?? { body: '{}', base64Encoded: false }
      }
      return {}
    }),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, fn)
      return dbg
    }),
    removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      if (listeners.get(event) === fn) listeners.delete(event)
      return dbg
    })
  }
  const wc = { debugger: dbg, isDestroyed: () => false, id: 7 } as unknown as WebContents
  return {
    wc,
    dbg,
    listeners,
    emitMessage: (method, params, sessionId) => {
      const listener = listeners.get('message')
      listener?.({}, method, params, sessionId)
    },
    setBody: (requestId, result) => { bodies.set(requestId, result) },
    commands: method => dbg.sendCommand.mock.calls.filter(([name]) => name === method)
  }
}

function responseMeta(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'r-1',
    type: 'XHR',
    response: {
      url: 'https://h5api.m.taobao.com/h5/mtop.relationrecommend.wirelessrecommend.recommend/1.0/',
      status: 200,
      mimeType: 'application/json',
      headers: { 'Content-Type': 'application/json', 'X-Powered-By': 'mtop' },
      ...overrides
    }
  }
}

/** Let the fire-and-forget `Network.loadingFinished` handler finish its awaits. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const TAG = 'taobao.capture'
/** Production arms the capture inside work() after the 拍立淘 submit click. */
function makeCapture(wc: WebContents, tag = TAG) {
  const capture = createNetworkCapture(wc, tag)
  const run = capture.capture.bind(capture)
  capture.capture = (req, work, signal) => run(req, async () => {
    capture.arm()
    await work()
  }, signal)
  return capture
}


beforeEach(() => {
  vi.clearAllMocks()
})

describe('createNetworkCapture / CDP lifecycle', () => {
  it('enables the four domains in order and is idempotent', async () => {
    const { wc, dbg, listeners } = fakeWebContents()
    const capture = makeCapture(wc, TAG)

    expect(await capture.attach()).toBe(true)
    expect(dbg.on).toHaveBeenCalledWith('message', expect.any(Function))
    expect(listeners.size).toBe(1)
    expect(dbg.sendCommand.mock.calls.map(([method]) => method)).toEqual([
      'Network.enable', 'Page.enable', 'Runtime.enable', 'DOM.enable'
    ])

    expect(await capture.attach()).toBe(true)
    expect(dbg.on).toHaveBeenCalledTimes(1)
    expect(dbg.sendCommand).toHaveBeenCalledTimes(4)
  })

  it('attaches the debugger with protocol 1.3 when it is not attached yet', async () => {
    const { wc, dbg } = fakeWebContents()
    dbg.isAttached.mockReturnValue(false)
    const capture = makeCapture(wc, TAG)

    expect(await capture.attach()).toBe(true)
    expect(dbg.attach).toHaveBeenCalledWith('1.3')
  })

  it('fails fast on a required enable failure and retries after a fresh target', async () => {
    const { wc, dbg, listeners } = fakeWebContents()
    dbg.sendCommand.mockRejectedValueOnce(new Error('Network.enable blocked'))
    const capture = makeCapture(wc, TAG)
    expect(await capture.attach()).toBe(false)
    expect(mockLogger.warn).toHaveBeenCalledWith(TAG, 'CDP enable failed', expect.objectContaining({ method: 'Network.enable' }))
    // The listener stays registered: a later attach on a loaded page retries
    // the enable sequence without adding a second listener.
    expect(listeners.size).toBe(1)
    expect(await capture.attach()).toBe(true)
    expect(dbg.on).toHaveBeenCalledTimes(1)

    const bare = makeCapture({} as WebContents, TAG)
    expect(await bare.attach()).toBe(false)
    await expect(bare.capture({ parse: () => [], timeoutMs: 20 }, async () => {}))
      .rejects.toThrow('淘宝搜索视图的调试通道不可用')

    dbg.isAttached.mockImplementation(() => { throw new Error('view gone') })
    const broken = makeCapture(wc, TAG)
    expect(await broken.attach()).toBe(false)
  })

  it('detaches once and can be attached again', async () => {
    const { wc, dbg, listeners } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    await capture.attach()

    capture.detach()
    capture.detach()
    expect(dbg.removeListener).toHaveBeenCalledTimes(1)
    expect(dbg.removeListener).toHaveBeenCalledWith('message', expect.any(Function))
    expect(listeners.size).toBe(0)

    expect(await capture.attach()).toBe(true)
    expect(dbg.on).toHaveBeenCalledTimes(2)
  })

  it('re-enables CDP agents after navigation invalidates the page target', async () => {
    const { wc, dbg, listeners } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    expect(await capture.attach()).toBe(true)
    expect(dbg.sendCommand).toHaveBeenCalledTimes(4)

    // Navigation calls invalidate(); the next attach/refresh must re-enable
    // on the fresh target instead of returning the cached success.
    capture.invalidate()
    expect(await capture.refresh()).toBe(true)
    expect(dbg.sendCommand.mock.calls.slice(4).map(([method]) => method)).toEqual([
      'Network.enable', 'Page.enable', 'Runtime.enable', 'DOM.enable'
    ])
    expect(await capture.attach()).toBe(true)
    expect(dbg.sendCommand).toHaveBeenCalledTimes(8)
    expect(listeners.size).toBe(1)
  })
})

describe('response capture chain', () => {
  it('ignores homepage recommendation rows until the 拍立淘 submit click arms it', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = createNetworkCapture(wc, TAG)
    setBody('r-1', { body: '{"itemList":[1]}' })
    setBody('r-2', { body: '{"itemList":[2]}' })
    const parse = vi.fn((body: string) => JSON.parse(body).itemList as number[])
    const outcome = await capture.capture(
      { parse, settle: items => items.length >= 1, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
        await flush()
        capture.arm()
        emitMessage('Network.responseReceived', {
          requestId: 'r-2', type: 'XHR',
          response: {
            url: 'https://h5api.m.taobao.com/h5/mtop.relationrecommend.wirelessrecommend.recommend/2.0/',
            status: 200, mimeType: 'application/json', headers: {}
          }
        })
        emitMessage('Network.loadingFinished', { requestId: 'r-2' })
        await flush()
      }
    )
    expect(outcome.items).toEqual([2])
    expect(parse).toHaveBeenCalledTimes(1)
  })

  it('captures JSONP rows from responseReceived -> loadingFinished -> getResponseBody', async () => {
    const { wc, emitMessage, setBody, commands } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    capture.onNormalResponse = vi.fn()
    capture.onRisk = vi.fn()
    const jsonp = 'mtopjsonp1({"itemList":[{"title":"CD A","price":"70.00"}],"auctions":[]})'
    setBody('r-1', { body: jsonp, base64Encoded: false })
    const parse = vi.fn((body: string, meta: ResponseMeta) => {
      const start = body.indexOf('(')
      const json = JSON.parse(body.slice(start + 1, body.lastIndexOf(')')))
      expect(meta.requestId).toBe('r-1')
      expect(meta.status).toBe(200)
      expect(meta.mimeType).toBe('application/json')
      expect(meta.type).toBe('XHR')
      expect(meta.headers['content-type']).toBe('application/json')
      return json.itemList
    })

    const outcome = await capture.capture(
      { parse, settle: items => items.length >= 1, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' }, 'session-1')
      }
    )

    expect(outcome.items).toEqual([{ title: 'CD A', price: '70.00' }])
    expect(outcome.matched).toBe(1)
    expect(outcome.responses).toBe(1)
    expect(outcome.diagnostics).toContain('bodies=1')
    expect(outcome.diagnostics).toContain('matched=1')
    expect(outcome.diagnostics).toContain('hosts=h5api.m.taobao.com')
    // JSONP is not top-level JSON, so the diagnostics key list stays empty.
    expect(outcome.diagnostics).toMatch(/keys=\s+types=/)
    expect(parse).toHaveBeenCalledTimes(1)
    expect(capture.onNormalResponse).toHaveBeenCalledTimes(1)
    expect(capture.onRisk).not.toHaveBeenCalled()
    // A non-empty sessionId is forwarded as the third CDP argument.
    expect(commands('Network.getResponseBody')[0]).toEqual([
      'Network.getResponseBody', { requestId: 'r-1' }, 'session-1'
    ])
  })

  it('decodes base64 bodies and skips non-JSON mime types', async () => {
    const { wc, emitMessage, setBody, commands } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    const body = 'callback({"itemList":[{"title":"base64"}],"resultList":[]})'
    setBody('r-1', { body: Buffer.from(body).toString('base64'), base64Encoded: true })
    const parse = vi.fn((_body: string) => ['decoded'] as string[])

    const outcome = await capture.capture(
      { parse, settle: items => items.length > 0, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
        // An image response never reaches getResponseBody.
        emitMessage('Network.responseReceived', {
          requestId: 'img-1', type: 'Image',
          response: { url: 'https://img.example/cover.jpg', status: 200, mimeType: 'image/jpeg', headers: {} }
        })
        emitMessage('Network.loadingFinished', { requestId: 'img-1' })
      }
    )

    expect(outcome.items).toEqual(['decoded'])
    expect(parse.mock.calls[0][0]).toBe(body)
    expect(commands('Network.getResponseBody')).toHaveLength(1)
  })

  it('stops early on settle and ignores later responses', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', { body: '{"itemList":[1]}' })
    setBody('r-2', { body: '{"itemList":[2]}' })
    const parse = vi.fn((body: string) => JSON.parse(body).itemList as number[])
    const settle = vi.fn((items: readonly number[]) => items.length >= 1)
    const onNormal = vi.fn()
    capture.onNormalResponse = onNormal

    const outcome = await capture.capture(
      { parse, settle, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
        // The second response can arrive while the capture is winding down.
        emitMessage('Network.responseReceived', responseMeta({ requestId: 'r-2' }))
        emitMessage('Network.loadingFinished', { requestId: 'r-2' })
      }
    )

    expect(settle).toHaveBeenCalledWith([1], expect.any(Number))
    expect(outcome.items).toEqual([1])
    expect(onNormal).toHaveBeenCalledTimes(1)
  })

  it('caps accumulated rows with maxItems and ignores later 推荐 responses', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', { body: '{"itemList":[1,2,3]}' })
    setBody('r-2', { body: '{"itemList":[4,5]}' })
    const parse = vi.fn((body: string) => JSON.parse(body).itemList as number[])
    const settle = vi.fn(() => false)
    const onNormal = vi.fn()
    capture.onNormalResponse = onNormal

    const outcome = await capture.capture(
      { parse, settle, maxItems: 2, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
        await flush()
        emitMessage('Network.responseReceived', responseMeta({ requestId: 'r-2' }))
        emitMessage('Network.loadingFinished', { requestId: 'r-2' })
        await flush()
      }
    )

    expect(outcome.items).toEqual([1, 2])
    expect(outcome.matched).toBe(2)
    expect(outcome.diagnostics).toContain('cap=2')
    expect(parse).toHaveBeenCalledTimes(1)
    expect(onNormal).toHaveBeenCalledTimes(1)
    const matchedLog = mockLogger.debug.mock.calls.find(([, message]) => message === 'matched response')
    expect(matchedLog?.[2]).toMatchObject({ rule: 'image-recommend', rows: 3, kept: 2 })
    expect(String(matchedLog?.[2]?.shape)).toContain('root=')
  })

  it('retries getResponseBody once after 250ms', async () => {
    const { wc, emitMessage, setBody, commands } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    let calls = 0
    setBody('r-1', () => {
      calls++
      if (calls === 1) return new Error('No resource with given identifier found')
      return { body: '{"itemList":["retry-ok"]}' }
    })
    const parse = vi.fn((body: string) => JSON.parse(body).itemList as string[])

    const outcome = await capture.capture(
      { parse, settle: items => items.length > 0, timeoutMs: 2000 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
      }
    )

    expect(outcome.items).toEqual(['retry-ok'])
    expect(commands('Network.getResponseBody')).toHaveLength(2)
    expect(commands('Network.getResponseBody')[1][1]).toEqual({ requestId: 'r-1' })
  })

  it('gives up when both getResponseBody attempts fail', async () => {
    const { wc, emitMessage, setBody, commands } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', new Error('body gone'))
    const parse = vi.fn(() => [] as string[])

    const outcome = await capture.capture(
      { parse, timeoutMs: 1000 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
      }
    )

    expect(outcome.items).toEqual([])
    expect(commands('Network.getResponseBody')).toHaveLength(2)
    expect(mockLogger.debug).toHaveBeenCalledWith(TAG, 'response body unavailable', expect.any(Object))
  })

  it('matches opaque URLs by body markers and clamps bodies to 2M chars', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', { body: `{"itemList":[],"auctions":[],"padding":"${'x'.repeat(2_100_000)}"}` })
    const parse = vi.fn((body: string) => [body.length] as number[])

    const outcome = await capture.capture(
      { parse, settle: () => true, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', {
          requestId: 'r-1', type: 'Fetch',
          response: { url: 'https://example.com/opaque.json', status: 200, mimeType: 'application/json', headers: {} }
        })
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
      }
    )

    expect(outcome.items).toEqual([2_000_000])
    expect(outcome.diagnostics).toContain('bytes=2000000')
  })

  it('times out and logs a no-match diagnostic with hosts, paths and top-level keys', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', { body: '{"payload":{"irrelevant":true}}' })
    const parse = vi.fn(() => [] as string[])

    const outcome = await capture.capture({ parse, timeoutMs: 20 }, async () => {
      emitMessage('Network.responseReceived', {
        requestId: 'r-1', type: 'XHR',
        response: { url: 'https://example.com/api.json', status: 200, mimeType: 'application/json', headers: {} }
      })
      emitMessage('Network.loadingFinished', { requestId: 'r-1' })
      await flush()
    })

    expect(outcome.items).toEqual([])
    expect(outcome.matched).toBe(0)
    expect(outcome.responses).toBe(1)
    expect(outcome.diagnostics).toContain('responses=1')
    expect(outcome.diagnostics).toContain('bodies=1')
    expect(outcome.diagnostics).toContain('hosts=example.com')
    expect(outcome.diagnostics).toContain('keys=payload')
    expect(parse).not.toHaveBeenCalled()
    expect(mockLogger.warn).toHaveBeenCalledWith(TAG, 'no matching response', {
      diagnostics: outcome.diagnostics,
      paths: ['example.com/api.json']
    })
  })

  it('propagates a work error when nothing was captured', async () => {
    const { wc } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    await expect(capture.capture(
      { parse: () => [], timeoutMs: 20 },
      async () => { throw new Error('upload failed') }
    )).rejects.toThrow('upload failed')
  })

  it('keeps captured rows when work fails afterwards', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', { body: '{"itemList":["ok"]}' })
    const outcome = await capture.capture(
      { parse: (body: string) => JSON.parse(body).itemList as string[], settle: () => true, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
      }
    )
    expect(outcome.items).toEqual(['ok'])
  })

  it('rejects an aborted capture before starting it', async () => {
    const { wc } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    const controller = new AbortController()
    controller.abort()
    await expect(capture.capture(
      { parse: () => [], timeoutMs: 100 }, async () => {}, controller.signal
    )).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('risk signals during capture', () => {
  it('reports a login redirect from responseReceived metadata', async () => {
    const { wc, emitMessage } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    const onRisk = vi.fn()
    capture.onRisk = onRisk

    const outcome = await capture.capture({ parse: () => [], timeoutMs: 30 }, async () => {
      emitMessage('Network.responseReceived', {
        requestId: 'r-login', type: 'Document',
        response: {
          url: 'https://login.taobao.com/member/login.jhtml', status: 302,
          mimeType: 'text/html', headers: {}
        }
      })
    })

    expect(onRisk).toHaveBeenCalledWith('login', expect.objectContaining({
      requestId: 'r-login', status: 302, url: 'https://login.taobao.com/member/login.jhtml'
    }))
    expect(outcome.diagnostics).toContain('markerHits=1')
    expect(TAOBAO_RISK_CHANNEL).toBe('taobao:risk')
  })

  it('reports an x5sec header signal', async () => {
    const { wc, emitMessage } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    capture.onRisk = vi.fn()
    await capture.capture({ parse: () => [], timeoutMs: 30 }, async () => {
      emitMessage('Network.responseReceived', {
        requestId: 'r-x5', type: 'XHR',
        response: {
          url: 'https://h5api.m.taobao.com/api', status: 200,
          mimeType: 'application/json', headers: { 'X-X5SEC': 'challenge' }
        }
      })
    })
    expect(capture.onRisk).toHaveBeenCalledWith('x5secdata', expect.objectContaining({ requestId: 'r-x5' }))
  })

  it('skips a body carrying a validate marker instead of parsing it', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    const onRisk = vi.fn()
    capture.onRisk = onRisk
    const parse = vi.fn(() => ['row'] as string[])
    setBody('r-1', { body: '{"error":"FAIL_SYS_USER_VALIDATE","itemList":[1],"auctions":[]}' })

    const outcome = await capture.capture(
      { parse, settle: () => true, timeoutMs: 300 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
      }
    )

    expect(onRisk).toHaveBeenCalledWith('validate', expect.objectContaining({ requestId: 'r-1' }))
    expect(parse).not.toHaveBeenCalled()
    expect(outcome.items).toEqual([])
    expect(outcome.diagnostics).toContain('markerHits=1')
  })

  it('tolerates a parse failure without breaking the capture', async () => {
    const { wc, emitMessage, setBody } = fakeWebContents()
    const capture = makeCapture(wc, TAG)
    setBody('r-1', { body: '{"itemList":[1]}' })
    const outcome = await capture.capture(
      { parse: () => { throw new Error('bad shape') }, timeoutMs: 60 },
      async () => {
        emitMessage('Network.responseReceived', responseMeta())
        emitMessage('Network.loadingFinished', { requestId: 'r-1' })
        await flush()
      }
    )
    expect(outcome.items).toEqual([])
    expect(mockLogger.warn).toHaveBeenCalledWith(TAG, 'response parse failed', expect.any(Object))
  })
})

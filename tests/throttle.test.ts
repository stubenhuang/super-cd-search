import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ipcMain, session } from 'electron'
import {
  throttledFetch,
  getThrottleStatus,
  registerThrottleIpc
} from '../src/main/throttle'

const { mockGetSetting } = vi.hoisted(() => ({
  mockGetSetting: vi.fn()
}))

vi.mock('../src/main/settings', () => ({
  getSetting: mockGetSetting
}))

// `proxyFetch` uses the isolated in-memory session, not Node's global fetch.
const proxySessionStub = session.fromPartition('app-proxy', { cache: false })
const sessionFetchMock = proxySessionStub.fetch as unknown as ReturnType<typeof vi.fn>

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock = sessionFetchMock
  fetchMock.mockReset()
  vi.mocked(proxySessionStub.setProxy).mockClear()
  vi.mocked(proxySessionStub.closeAllConnections).mockClear()
  mockGetSetting.mockReturnValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

/** Fresh module instance so the proxy signature cache starts empty. */
async function freshThrottledFetch() {
  vi.resetModules()
  return (await import('../src/main/throttle')).throttledFetch
}

function enableProxy(port = 1080) {
  mockGetSetting.mockImplementation((key: string) => {
    if (key === 'proxyEnabled') return true
    if (key === 'proxyHost') return '127.0.0.1'
    if (key === 'proxyPort') return port
    return undefined
  })
}

describe('throttledFetch', () => {
  it('performs a plain fetch after the domain delay', async () => {
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))

    const promise = throttledFetch('plain.test', 'https://plain.test/1')
    await vi.advanceTimersByTimeAsync(10000)
    const response = await promise

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledWith('https://plain.test/1', expect.objectContaining({ signal: expect.anything() }))
  })

  it('uses a custom delay range when provided', async () => {
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))

    const promise = throttledFetch(
      'custom.test',
      'https://custom.test/1',
      undefined,
      { minDelay: 10, maxDelay: 20 }
    )
    await vi.advanceTimersByTimeAsync(30)
    const response = await promise

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('spaces consecutive requests from the completion of the previous one', async () => {
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))

    const first = throttledFetch('spaced.test', 'https://spaced.test/1', undefined, { minDelay: 200, maxDelay: 200 })
    await vi.advanceTimersByTimeAsync(50)
    await first

    const second = throttledFetch('spaced.test', 'https://spaced.test/2', undefined, { minDelay: 200, maxDelay: 200 })
    await vi.advanceTimersByTimeAsync(50)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(200)
    await second
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('serializes requests queued in the same event-loop turn', async () => {
    const resolvers: Array<(response: Response) => void> = []
    fetchMock.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)))

    const requests = [1, 2, 3].map(index => throttledFetch(
      'burst.test',
      `https://burst.test/${index}`,
      undefined,
      { minDelay: 0, maxDelay: 0 }
    ))

    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    resolvers.shift()!(new Response('one', { status: 200 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    resolvers.shift()!(new Response('two', { status: 200 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    resolvers.shift()!(new Response('three', { status: 200 }))
    await vi.advanceTimersByTimeAsync(0)
    await Promise.all(requests)
  })

  it('retries with backoff on 429 responses', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('rate', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))

    const promise = throttledFetch('retry.test', 'https://retry.test/1')
    await vi.advanceTimersByTimeAsync(6000)
    await vi.advanceTimersByTimeAsync(2000)
    await vi.advanceTimersByTimeAsync(6000)
    const response = await promise

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects after exhausting all retries', async () => {
    fetchMock.mockResolvedValue(new Response('rate', { status: 429 }))

    const promise = throttledFetch('exhaust.test', 'https://exhaust.test/1')
    const assertion = expect(promise).rejects.toThrow(/Rate limited by exhaust\.test after 3 retries/)
    await vi.advanceTimersByTimeAsync(6000)
    await vi.advanceTimersByTimeAsync(2000 + 6000)
    await vi.advanceTimersByTimeAsync(4000 + 6000)
    await vi.advanceTimersByTimeAsync(8000 + 6000)

    await assertion
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('uses a custom backoff schedule and retry cap', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('rate', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))

    const promise = throttledFetch('custom-backoff.test', 'https://custom-backoff.test/1', undefined, {
      minDelay: 0, maxDelay: 0, backoffDelays: [100, 200], maxRetries: 1
    })
    await vi.advanceTimersByTimeAsync(1000)
    const response = await promise

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('stops at the custom retry cap', async () => {
    fetchMock.mockResolvedValue(new Response('rate', { status: 429 }))

    const promise = throttledFetch('custom-cap.test', 'https://custom-cap.test/1', undefined, {
      minDelay: 0, maxDelay: 0, backoffDelays: [100], maxRetries: 1
    })
    const assertion = expect(promise).rejects.toThrow(/Rate limited by custom-cap\.test after 1 retries/)
    await vi.advanceTimersByTimeAsync(1000)

    await assertion
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects and propagates fetch errors', async () => {
    fetchMock.mockRejectedValue(new Error('network failure'))

    const promise = throttledFetch('error.test', 'https://error.test/1')
    const assertion = expect(promise).rejects.toThrow('network failure')
    await vi.advanceTimersByTimeAsync(10000)

    await assertion
  })

  it('aborts the request after the configured timeout', async () => {
    fetchMock.mockImplementation((_url: string, opts: RequestInit) => {
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => reject(new Error('Aborted')))
      })
    })

    const promise = throttledFetch('timeout.test', 'https://timeout.test/1', undefined, {
      minDelay: 10,
      maxDelay: 10,
      timeoutMs: 100
    })
    const assertion = expect(promise).rejects.toThrow('Aborted')

    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(100)
    await assertion
  })

  it('removes a queued request when the caller aborts', async () => {
    let resolveFirst!: (response: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))

    const first = throttledFetch('cancel-queue.test', 'https://cancel-queue.test/1', undefined, { minDelay: 0, maxDelay: 0 })
    await vi.advanceTimersByTimeAsync(0)
    const controller = new AbortController()
    const second = throttledFetch('cancel-queue.test', 'https://cancel-queue.test/2', { signal: controller.signal }, { minDelay: 0, maxDelay: 0 })
    const assertion = expect(second).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await assertion

    resolveFirst(new Response('ok', { status: 200 }))
    await vi.advanceTimersByTimeAsync(0)
    await first
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('forwards caller cancellation to an active fetch', async () => {
    fetchMock.mockImplementation((_url: string, opts: RequestInit) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(new Error('caller aborted')))
    }))
    const controller = new AbortController()
    const promise = throttledFetch('cancel-active.test', 'https://cancel-active.test/1', { signal: controller.signal }, { minDelay: 0, maxDelay: 0 })
    const assertion = expect(promise).rejects.toThrow('caller aborted')
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await assertion
  })

  it('applies the SOCKS proxy to the session before fetching', async () => {
    const freshFetch = await freshThrottledFetch()
    enableProxy()
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))

    const promise = freshFetch('proxy.test', 'https://proxy.test/1')
    await vi.advanceTimersByTimeAsync(10000)
    await promise

    expect(proxySessionStub.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1080'
    })
    expect((proxySessionStub.setProxy as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0])
      .toBeLessThan(fetchMock.mock.invocationCallOrder[0])
    const [, options] = fetchMock.mock.calls[0]
    expect(options.signal).toBeDefined()
    // Node's `fetch` used to receive an `agent` option that undici silently ignored.
    expect(options.agent).toBeUndefined()
  })

  it('does not reapply an unchanged proxy signature across requests', async () => {
    const freshFetch = await freshThrottledFetch()
    enableProxy(1081)
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))

    const first = freshFetch('reuse.test', 'https://reuse.test/1')
    await vi.advanceTimersByTimeAsync(10000)
    await first

    const second = freshFetch('reuse.test', 'https://reuse.test/2')
    await vi.advanceTimersByTimeAsync(10000)
    await second

    expect(proxySessionStub.setProxy).toHaveBeenCalledTimes(1)
    expect(proxySessionStub.closeAllConnections).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('clears the session proxy when the setting is disabled', async () => {
    const freshFetch = await freshThrottledFetch()
    enableProxy()
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))

    const first = freshFetch('clear.test', 'https://clear.test/1')
    await vi.advanceTimersByTimeAsync(10000)
    await first

    mockGetSetting.mockReturnValue(undefined)
    const second = freshFetch('clear.test', 'https://clear.test/2')
    await vi.advanceTimersByTimeAsync(10000)
    await second

    expect(proxySessionStub.closeAllConnections).toHaveBeenCalledTimes(1)
    expect(proxySessionStub.setProxy).toHaveBeenLastCalledWith({})
    expect(proxySessionStub.setProxy).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'direct' })
    )
  })
})

describe('getThrottleStatus', () => {
  it('reports empty domains when nothing has been requested', async () => {
    vi.resetModules()
    const { getThrottleStatus } = await import('../src/main/throttle')
    expect(getThrottleStatus()).toEqual({ domains: {} })
  })

  it('reports an idle domain after a completed request', async () => {
    vi.resetModules()
    const mod = await import('../src/main/throttle')
    fetchMock.mockResolvedValue(new Response('ok', { status: 200 }))
    const promise = mod.throttledFetch('status.test', 'https://status.test/1')
    await vi.advanceTimersByTimeAsync(10000)
    await promise

    expect(mod.getThrottleStatus().domains['status.test']).toMatchObject({
      pendingRequests: 0,
      active: false,
      backoffAttempt: null,
      nextBackoffDelay: null
    })
  })
})

describe('registerThrottleIpc', () => {
  it('registers a getThrottleStatus handler', async () => {
    vi.resetModules()
    const mod = await import('../src/main/throttle')
    mod.registerThrottleIpc()
    const call = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'getThrottleStatus')
    expect(call).toBeDefined()
    expect(call![1]()).toEqual({ domains: {} })
  })
})

describe('queueKey', () => {
  it('lets two pages of one host run concurrently when they opt into separate queues', async () => {
    const resolvers: Array<(response: Response) => void> = []
    fetchMock.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)))

    const one = throttledFetch('shared.test', 'https://shared.test/one', undefined,
      { minDelay: 0, maxDelay: 0, queueKey: 'shared.test/one' })
    const two = throttledFetch('shared.test', 'https://shared.test/two', undefined,
      { minDelay: 0, maxDelay: 0, queueKey: 'shared.test/two' })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    resolvers.forEach(resolve => resolve(new Response('ok', { status: 200 })))
    await Promise.all([one, two])
  })
})

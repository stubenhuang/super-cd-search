import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcMain, session } from 'electron'
import { TAOBAO_SEARCH_PARTITION } from '../src/shared/taobao-search'
import { clearTaobaoLoginState } from '../src/main/taobao-search/login-state'
import { registerTaobaoSearchIpc } from '../src/main/ipc/taobao-search'
import { registeredHandler } from './helpers/ipc'

const { mockQueueState, mockRiskState, mockDispose, mockShown, clearingFlag, mockBeginClear, mockEndClear, mockIsClearing, mockDrainQueue } = vi.hoisted(() => {
  const flag = { value: false }
  return {
    mockQueueState: vi.fn(() => ({ pending: 0, active: false, paused: false, phaseOne: 0 })),
    mockRiskState: vi.fn(() => ({ phase: 'idle', reason: null, catalogNumber: null })),
    mockDispose: vi.fn(),
    mockShown: vi.fn(() => false),
    clearingFlag: flag,
    mockBeginClear: vi.fn(() => {
      if (flag.value) return false
      flag.value = true
      return true
    }),
    mockEndClear: vi.fn(() => { flag.value = false }),
    mockIsClearing: vi.fn(() => flag.value),
    mockDrainQueue: vi.fn()
  }
})

vi.mock('../src/main/taobao-search/queue', () => ({
  taobaoQueueState: mockQueueState,
  beginTaobaoLoginClear: mockBeginClear,
  endTaobaoLoginClear: mockEndClear,
  isTaobaoLoginClearing: mockIsClearing,
  drainTaobaoQueue: mockDrainQueue
}))
vi.mock('../src/main/taobao-search/risk', () => ({
  cancelTaobaoRisk: vi.fn(),
  getTaobaoRiskState: mockRiskState,
  setTaobaoRiskBounds: vi.fn()
}))
vi.mock('../src/main/taobao-search/session-view', () => ({
  getTaobaoSession: vi.fn(),
  hideTaobaoSessionView: vi.fn(),
  disposeTaobaoSession: mockDispose,
  isTaobaoSessionViewShown: mockShown
}))

// tests/setup.ts returns the same stub for every partition.
const ses = session.fromPartition('app-proxy', { cache: false }) as unknown as {
  clearStorageData: ReturnType<typeof vi.fn>
  clearCache: ReturnType<typeof vi.fn>
}
const IDLE_QUEUE = { pending: 0, active: false, paused: false, phaseOne: 0 }

/** The lock is released from both removals' finally chain on later microtasks. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe('拍立淘 login state clear', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearingFlag.value = false
    ses.clearStorageData.mockResolvedValue(undefined)
    ses.clearCache.mockResolvedValue(undefined)
    mockQueueState.mockReturnValue(IDLE_QUEUE)
    mockRiskState.mockReturnValue({ phase: 'idle', reason: null, catalogNumber: null })
    mockShown.mockReturnValue(false)
    registerTaobaoSearchIpc()
  })

  afterEach(() => vi.useRealTimers())

  it('disposes the hidden view before clearing only the taobao partition', async () => {
    expect(await clearTaobaoLoginState()).toBe('ok')
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(session.fromPartition).toHaveBeenCalledTimes(1)
    expect(session.fromPartition).toHaveBeenCalledWith(TAOBAO_SEARCH_PARTITION)
    // No options: cookies + localstorage + serviceworkers, all quotas.
    expect(ses.clearStorageData).toHaveBeenCalledWith()
    expect(ses.clearCache).toHaveBeenCalledTimes(1)
    expect(mockDispose.mock.invocationCallOrder[0])
      .toBeLessThan(ses.clearStorageData.mock.invocationCallOrder[0])
    expect(mockDrainQueue).not.toHaveBeenCalled()
    await flush()
    expect(mockEndClear).toHaveBeenCalledTimes(1)
    expect(clearingFlag.value).toBe(false)
  })

  it('allows phase-one text sources, which never own the hidden view', async () => {
    mockQueueState.mockReturnValue({ ...IDLE_QUEUE, phaseOne: 3 })
    expect(await clearTaobaoLoginState()).toBe('ok')
    expect(ses.clearStorageData).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an active job', { ...IDLE_QUEUE, active: true }, 'idle', false],
    ['a pending job', { ...IDLE_QUEUE, pending: 2 }, 'idle', false],
    ['a paused queue', { ...IDLE_QUEUE, paused: true }, 'idle', false],
    ['a login dialog', IDLE_QUEUE, 'login', false],
    ['a challenge dialog', IDLE_QUEUE, 'challenge', false],
    ['a verifying dialog', IDLE_QUEUE, 'verifying', false],
    ['a shown list page', IDLE_QUEUE, 'idle', true]
  ])('refuses without touching the view or partition while %s', async (_label, queue, phase, shown) => {
    mockQueueState.mockReturnValue(queue)
    mockRiskState.mockReturnValue({ phase, reason: null, catalogNumber: null })
    mockShown.mockReturnValue(shown)
    expect(await clearTaobaoLoginState()).toBe('busy')
    expect(mockBeginClear).not.toHaveBeenCalled()
    expect(mockDispose).not.toHaveBeenCalled()
    expect(ses.clearStorageData).not.toHaveBeenCalled()
    expect(ses.clearCache).not.toHaveBeenCalled()
  })

  it('refuses a second clear while the session is already locked', async () => {
    expect(mockBeginClear()).toBe(true)
    expect(await clearTaobaoLoginState()).toBe('busy')
    expect(mockDispose).not.toHaveBeenCalled()
    expect(ses.clearStorageData).not.toHaveBeenCalled()
  })

  it('reports a failed clear, drains held jobs and releases the lock', async () => {
    ses.clearStorageData.mockRejectedValueOnce(new Error('disk busy'))
    expect(await clearTaobaoLoginState()).toBe('failed')
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(ses.clearCache).not.toHaveBeenCalled()
    expect(mockDrainQueue).toHaveBeenCalledWith('login-clear-failed')
    await flush()
    expect(mockEndClear).toHaveBeenCalledTimes(1)
    expect(clearingFlag.value).toBe(false)
  })

  it('reports a failed teardown and releases the lock', async () => {
    mockDispose.mockImplementationOnce(() => { throw new Error('debugger detach failed') })
    expect(await clearTaobaoLoginState()).toBe('failed')
    expect(ses.clearStorageData).not.toHaveBeenCalled()
    expect(mockDrainQueue).toHaveBeenCalledWith('login-clear-failed')
    expect(mockEndClear).toHaveBeenCalledTimes(1)
    expect(clearingFlag.value).toBe(false)
  })

  it('keeps the HTTP-cache cleanup best effort after cookies were cleared', async () => {
    ses.clearCache.mockRejectedValueOnce(new Error('cache directory locked'))
    expect(await clearTaobaoLoginState()).toBe('ok')
    expect(mockDrainQueue).not.toHaveBeenCalled()
    await flush()
    expect(clearingFlag.value).toBe(false)
  })

  it('waits for a slow but successful clear and reports only its real outcome', async () => {
    vi.useFakeTimers()
    let finish: () => void = () => {}
    ses.clearStorageData.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    let outcome: string | null = null
    void clearTaobaoLoginState().then(result => { outcome = result })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(outcome).toBeNull()
    expect(mockEndClear).not.toHaveBeenCalled()
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toBe('ok')
    expect(ses.clearCache).toHaveBeenCalledTimes(1)
    expect(mockEndClear).toHaveBeenCalledTimes(1)
    expect(mockDrainQueue).not.toHaveBeenCalled()
    expect(clearingFlag.value).toBe(false)
  })

  it('does not let a stuck HTTP-cache cleanup fail the clear', async () => {
    vi.useFakeTimers()
    ses.clearCache.mockImplementationOnce(() => new Promise<void>(() => {}))
    const pending = clearTaobaoLoginState()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await pending).toBe('ok')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockDrainQueue).not.toHaveBeenCalled()
    expect(mockEndClear).toHaveBeenCalledTimes(1)
  })

  it('releases the lock at the watchdog when Chromium never finishes', async () => {
    vi.useFakeTimers()
    ses.clearStorageData.mockImplementationOnce(() => new Promise<void>(() => {}))
    const pending = clearTaobaoLoginState()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await pending).toBe('failed')
    expect(clearingFlag.value).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(clearingFlag.value).toBe(false)
    expect(mockDrainQueue).toHaveBeenCalledWith('login-clear-watchdog')
    expect(mockEndClear).toHaveBeenCalledTimes(1)
  })

  it('bounds the reply but holds the lock until a stalled removal settles', async () => {
    vi.useFakeTimers()
    let finish: () => void = () => {}
    ses.clearStorageData.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const pending = clearTaobaoLoginState()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await pending).toBe('failed')
    expect(mockDrainQueue).toHaveBeenCalledWith('login-clear-failed')
    expect(clearingFlag.value).toBe(true)
    // No job or second clear may recreate the view while cookies are in flux.
    expect(await clearTaobaoLoginState()).toBe('busy')
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockEndClear).toHaveBeenCalledTimes(1)
    expect(clearingFlag.value).toBe(false)
    expect(await clearTaobaoLoginState()).toBe('ok')
  })

  it('exposes the result over IPC, including the busy refusal', async () => {
    const handler = registeredHandler(ipcMain, 'taobao:login:clear')
    expect(typeof handler).toBe('function')
    expect(await handler?.({})).toBe('ok')
    expect(ses.clearStorageData).toHaveBeenCalledTimes(1)
    mockShown.mockReturnValue(true)
    expect(await handler?.({})).toBe('busy')
    expect(ses.clearStorageData).toHaveBeenCalledTimes(1)
  })
})

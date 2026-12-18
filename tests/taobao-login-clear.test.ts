import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcMain, session } from 'electron'
import { TAOBAO_SEARCH_PARTITION } from '../src/shared/taobao-search'
import { clearTaobaoLoginState } from '../src/main/taobao-search/login-state'
import { registerTaobaoSearchIpc } from '../src/main/ipc/taobao-search'
import { registeredHandler } from './helpers/ipc'

const { mockQueueState, mockRiskState, mockDispose, mockShown } = vi.hoisted(() => ({
  mockQueueState: vi.fn(() => ({ pending: 0, active: false, paused: false, phaseOne: 0 })),
  mockRiskState: vi.fn(() => ({ phase: 'idle', reason: null, catalogNumber: null })),
  mockDispose: vi.fn(),
  mockShown: vi.fn(() => false)
}))

vi.mock('../src/main/taobao-search/queue', () => ({ taobaoQueueState: mockQueueState }))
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
}
const IDLE_QUEUE = { pending: 0, active: false, paused: false, phaseOne: 0 }

describe('拍立淘 login state clear', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ses.clearStorageData.mockResolvedValue(undefined)
    mockQueueState.mockReturnValue(IDLE_QUEUE)
    mockRiskState.mockReturnValue({ phase: 'idle', reason: null, catalogNumber: null })
    mockShown.mockReturnValue(false)
    registerTaobaoSearchIpc()
  })

  it('disposes the hidden view before clearing only the taobao partition', async () => {
    expect(await clearTaobaoLoginState()).toBe('ok')
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(session.fromPartition).toHaveBeenCalledTimes(1)
    expect(session.fromPartition).toHaveBeenCalledWith(TAOBAO_SEARCH_PARTITION)
    // No options: cookies + localstorage + serviceworkers, all quotas.
    expect(ses.clearStorageData).toHaveBeenCalledWith()
    expect(mockDispose.mock.invocationCallOrder[0])
      .toBeLessThan(ses.clearStorageData.mock.invocationCallOrder[0])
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
    expect(mockDispose).not.toHaveBeenCalled()
    expect(ses.clearStorageData).not.toHaveBeenCalled()
  })

  it('reports a failed clear instead of throwing', async () => {
    ses.clearStorageData.mockRejectedValueOnce(new Error('disk busy'))
    expect(await clearTaobaoLoginState()).toBe('failed')
    expect(mockDispose).toHaveBeenCalledTimes(1)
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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * 拍立淘 risk-control state machine. The module keeps module-level singletons
 * (state, bounds, guards, timers), so each case uses vi.resetModules() and fake
 * timers; the electron-facing broadcaster, overlay owner and queue are mocked.
 */

const {
  mockBroadcast, mockSetOverlay, mockPause, mockResume, mockBlock,
  mockIsBlocked, mockIsClearing, mockCurrentCatalog, mockBatchId, mockLogger
} = vi.hoisted(() => ({
  mockBroadcast: vi.fn(),
  mockSetOverlay: vi.fn(() => false),
  mockPause: vi.fn(),
  mockResume: vi.fn(),
  mockBlock: vi.fn(),
  mockIsBlocked: vi.fn(() => false),
  mockIsClearing: vi.fn(() => false),
  mockCurrentCatalog: vi.fn(() => null),
  mockBatchId: vi.fn(() => 0),
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/window-broadcast', () => ({ broadcastToWindows: mockBroadcast }))
vi.mock('../src/main/listing/browser-shell', () => ({ setListingOverlayReason: mockSetOverlay }))
vi.mock('../src/main/taobao-search/queue', () => ({
  pauseTaobaoQueue: mockPause,
  resumeTaobaoQueue: mockResume,
  blockTaobaoQueue: mockBlock,
  isTaobaoQueueBlocked: mockIsBlocked,
  isTaobaoLoginClearing: mockIsClearing,
  currentTaobaoCatalog: mockCurrentCatalog,
  taobaoBatchId: mockBatchId
}))
vi.mock('../src/main/logger', () => ({ logger: mockLogger }))

import {
  TAOBAO_RISK_CHANNEL,
  TAOBAO_RISK_TIMEOUT_MS,
  TAOBAO_RECOVERY_QUIET_MS
} from '../src/shared/taobao-search'

type RiskModule = typeof import('../src/main/taobao-search/risk')

async function freshRisk(): Promise<RiskModule> {
  vi.resetModules()
  return import('../src/main/taobao-search/risk')
}

function adapter(isLoginUrl = false, isLoggedIn = false) {
  return {
    setVisibleRect: vi.fn(),
    isLoginUrl: vi.fn(() => isLoginUrl),
    isLoggedIn: vi.fn(async () => isLoggedIn)
  }
}

const BOUNDS = { x: 10, y: 20, width: 320, height: 240 }

beforeEach(() => {
  vi.clearAllMocks()
  mockIsBlocked.mockReturnValue(false)
  mockIsClearing.mockReturnValue(false)
  mockCurrentCatalog.mockReturnValue(null)
  mockBatchId.mockReturnValue(0)
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('reportTaobaoRisk', () => {
  it('ignores late signals from the disposed view while the login clear owns the session', async () => {
    mockIsClearing.mockReturnValue(true)
    const r = await freshRisk()
    r.registerRiskViewAdapter(adapter())
    r.reportTaobaoRisk('login', { url: 'https://login.taobao.com/member/login.jhtml' })
    expect(r.getTaobaoRiskState().phase).toBe('idle')
    expect(mockBroadcast).not.toHaveBeenCalled()
    expect(mockPause).not.toHaveBeenCalled()
    expect(mockSetOverlay).not.toHaveBeenCalled()
  })

  it('opens the login dialog, pauses the queue and rejects the active guard', async () => {
    const r = await freshRisk()
    const view = adapter()
    r.registerRiskViewAdapter(view)
    expect(r.setTaobaoRiskBounds(BOUNDS)).toBe(true)
    expect(r.setTaobaoRiskBounds({ x: 0, y: 0, width: 0, height: 10 })).toBe(false)
    const guard = r.createRiskGuard()
    const rejection = guard.promise.then(() => null, err => err as Error)

    r.reportTaobaoRisk('login', { url: 'https://login.taobao.com/member/login.jhtml', catalogNumber: 'CAT-1' })

    const state = r.getTaobaoRiskState()
    expect(state).toEqual({
      phase: 'login', reason: 'login', catalogNumber: 'CAT-1', message: '请扫码登录淘宝账号'
    })
    expect(mockBroadcast).toHaveBeenCalledWith(TAOBAO_RISK_CHANNEL, state)
    expect(mockSetOverlay).toHaveBeenCalledWith('taobao-risk', true)
    expect(mockPause).toHaveBeenCalledTimes(1)
    expect(view.setVisibleRect).toHaveBeenCalledWith(BOUNDS)
    expect(mockLogger.warn).toHaveBeenCalledWith('taobao.risk', 'risk signal detected', expect.objectContaining({
      kind: 'login', host: 'login.taobao.com'
    }))
    const err = await rejection
    expect(err).toBeInstanceOf(r.TaobaoChallengeError)
    expect(err?.message).toBe('请扫码登录淘宝账号')
    guard.dispose()
  })

  it('opens the challenge dialog for a slider signal and keeps the catalog number', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('slider', { catalogNumber: 'CAT-2' })
    expect(r.getTaobaoRiskState()).toEqual({
      phase: 'challenge', reason: 'slider', catalogNumber: 'CAT-2', message: '请手动完成滑动验证'
    })

    const framesBefore = mockBroadcast.mock.calls.length
    r.reportTaobaoRisk('validate', { catalogNumber: 'CAT-3' })
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'challenge', catalogNumber: 'CAT-2' })
    expect(mockBroadcast).toHaveBeenCalledTimes(framesBefore)
    expect(mockPause).toHaveBeenCalledTimes(1)
  })

  it('does not reject a disposed guard', async () => {
    const r = await freshRisk()
    const guard = r.createRiskGuard()
    guard.dispose()
    const observed = Promise.race([
      guard.promise.then(() => 'rejected'),
      Promise.resolve().then(() => 'pending')
    ])
    r.reportTaobaoRisk('x5secdata')
    await expect(observed).resolves.toBe('pending')
  })

  it('opens a fresh dialog for the next batch after a terminal phase', async () => {
    const r = await freshRisk()
    // A slider dialog recovers from a normal response; a login dialog would
    // need the authoritative cookie instead.
    r.reportTaobaoRisk('slider')
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState().phase).toBe('done')

    r.reportTaobaoRisk('x5secdata', { catalogNumber: 'CAT-NEW' })
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'challenge', reason: 'x5secdata', catalogNumber: 'CAT-NEW' })
    expect(mockBroadcast).toHaveBeenLastCalledWith(TAOBAO_RISK_CHANNEL, expect.objectContaining({ phase: 'challenge' }))
    expect(mockPause).toHaveBeenCalledTimes(2)
  })

  it('uses the active queue catalog when the signal carries no number', async () => {
    const r = await freshRisk()
    mockCurrentCatalog.mockReturnValue('CAT-QUEUE')
    r.reportTaobaoRisk('login', { url: 'https://login.taobao.com/' })

    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'login', catalogNumber: 'CAT-QUEUE' })
    expect(mockLogger.warn).toHaveBeenCalledWith('taobao.risk', 'risk signal detected',
      expect.objectContaining({ catalogNumber: 'CAT-QUEUE' }))
  })

  it('ignores late risk signals after a batch skip', async () => {
    const r = await freshRisk()
    mockIsBlocked.mockReturnValue(true)
    r.reportTaobaoRisk('login')

    expect(r.getTaobaoRiskState()).toEqual({ phase: 'idle', reason: null, catalogNumber: null })
    expect(mockBroadcast).not.toHaveBeenCalled()
    expect(mockPause).not.toHaveBeenCalled()
    expect(mockLogger.debug).toHaveBeenCalledWith('taobao.risk', 'risk signal ignored after batch skip', { kind: 'login' })
  })

  it('starts the cookie poll when a slider dialog is promoted to login', async () => {
    const r = await freshRisk()
    const view = adapter(false, true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('slider')
    expect(view.isLoggedIn).not.toHaveBeenCalled()

    r.reportTaobaoRisk('login')
    await vi.advanceTimersByTimeAsync(1500 + TAOBAO_RECOVERY_QUIET_MS)
    expect(view.isLoggedIn).toHaveBeenCalled()
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'done', reason: 'recovered' })
  })
})

describe('setTaobaoRiskBounds', () => {
  it('moves to verifying and shows the view when the renderer supplies a slot', async () => {
    const r = await freshRisk()
    const view = adapter()
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('validate', { catalogNumber: 'CAT-4' })

    expect(r.setTaobaoRiskBounds(BOUNDS)).toBe(true)
    expect(r.getTaobaoRiskState().phase).toBe('verifying')
    expect(view.setVisibleRect).toHaveBeenLastCalledWith(BOUNDS)
    expect(mockBroadcast).toHaveBeenLastCalledWith(TAOBAO_RISK_CHANNEL, expect.objectContaining({ phase: 'verifying' }))

    // A second bounds update while verifying does not re-emit a frame.
    const frames = mockBroadcast.mock.calls.length
    expect(r.setTaobaoRiskBounds({ ...BOUNDS, x: 40 })).toBe(true)
    expect(mockBroadcast).toHaveBeenCalledTimes(frames)
  })

  it('clears bounds and hides the view when the slot is removed', async () => {
    const r = await freshRisk()
    const view = adapter()
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    r.setTaobaoRiskBounds(BOUNDS)

    expect(r.setTaobaoRiskBounds(null)).toBe(true)
    expect(view.setVisibleRect).toHaveBeenLastCalledWith(null)
    expect(r.getTaobaoRiskState().phase).toBe('verifying')

    // A terminal (non-idle) phase still clears the view rect on a null slot.
    r.onTaobaoBatchEnd()
    view.setVisibleRect.mockClear()
    r.setTaobaoRiskBounds(null)
    expect(view.setVisibleRect).toHaveBeenCalledWith(null)
  })
})

describe('recovery and terminal states', () => {
  it('finalizes to done after the quiet window and restores the overlay owner', async () => {
    const r = await freshRisk()
    const view = adapter()
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('validate')
    r.setTaobaoRiskBounds(BOUNDS)
    r.reportNormalTaobaoResponse()

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS - 1)
    expect(r.getTaobaoRiskState().phase).toBe('verifying')
    await vi.advanceTimersByTimeAsync(1)

    expect(r.getTaobaoRiskState()).toEqual({
      phase: 'done', reason: 'recovered', catalogNumber: null, message: '验证完成，继续淘宝搜索'
    })
    expect(mockBroadcast).toHaveBeenLastCalledWith(TAOBAO_RISK_CHANNEL, expect.objectContaining({ phase: 'done' }))
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', false)
    expect(view.setVisibleRect).toHaveBeenLastCalledWith(null)
    expect(mockResume).toHaveBeenCalled()
    expect(mockBlock).not.toHaveBeenCalled()
    expect(mockLogger.info).toHaveBeenCalledWith('taobao.risk', 'risk state finalized', { phase: 'done', reason: 'recovered' })
  })

  it('restarts the quiet window on a repeated risk signal', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('validate')
    await vi.advanceTimersByTimeAsync(1000)
    r.reportTaobaoRisk('slider')
    r.reportNormalTaobaoResponse()

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS - 1)
    expect(r.getTaobaoRiskState().phase).toBe('challenge')
    await vi.advanceTimersByTimeAsync(1)
    expect(r.getTaobaoRiskState().phase).toBe('done')
  })

  it('requires the lgc cookie before recovering from a login dialog', async () => {
    const r = await freshRisk()
    const view = adapter(true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS * 2)
    expect(r.getTaobaoRiskState().phase).toBe('login')
    expect(view.isLoggedIn).toHaveBeenCalled()

    // Leaving the login domain is not proof that the QR scan succeeded.
    view.isLoginUrl.mockReturnValue(false)
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState().phase).toBe('login')

    view.isLoggedIn.mockResolvedValue(true)
    await vi.advanceTimersByTimeAsync(1500 + TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState().phase).toBe('done')
  })

  it('cancels on user cancel and rejects the guards', async () => {
    const r = await freshRisk()
    const view = adapter()
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('slider')
    const guard = r.createRiskGuard()
    const rejection = guard.promise.then(() => null, err => err as Error)

    r.cancelTaobaoRisk('cancel')

    expect(r.getTaobaoRiskState()).toEqual({
      phase: 'cancelled', reason: 'cancel', catalogNumber: null, message: '已跳过淘宝验证'
    })
    expect(await rejection).toMatchObject({ name: 'TaobaoChallengeError', message: '淘宝验证已取消' })
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', false)
    expect(view.setVisibleRect).toHaveBeenLastCalledWith(null)
    expect(mockBlock).toHaveBeenCalledWith('cancelled', '已跳过淘宝验证')
    expect(mockResume).toHaveBeenCalled()
  })

  it('treats an explicit timeout cancel as the timeout terminal phase', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('login')
    r.cancelTaobaoRisk('timeout')
    expect(r.getTaobaoRiskState()).toMatchObject({
      phase: 'timeout', reason: 'timeout', message: '等待淘宝验证超时'
    })
    expect(mockBlock).toHaveBeenCalledWith('timeout', '等待淘宝验证超时')
  })

  it('recovers from QR login via the cookie poll even while still on the login domain', async () => {
    const r = await freshRisk()
    const view = adapter(true, true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    await vi.advanceTimersByTimeAsync(1500)
    expect(view.isLoggedIn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'done', reason: 'recovered' })
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', false)
    expect(mockResume).toHaveBeenCalled()
  })

  it('is a no-op to cancel while idle', async () => {
    const r = await freshRisk()
    r.cancelTaobaoRisk('cancel')
    expect(r.getTaobaoRiskState()).toEqual({ phase: 'idle', reason: null, catalogNumber: null })
    expect(mockSetOverlay).not.toHaveBeenCalled()
    expect(mockResume).not.toHaveBeenCalled()
  })

  it('times out after five minutes and cleans up timers, view and overlay', async () => {
    const r = await freshRisk()
    const view = adapter()
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('x5secdata')
    const guard = r.createRiskGuard()
    const rejection = guard.promise.then(() => null, err => err as Error)

    await vi.advanceTimersByTimeAsync(TAOBAO_RISK_TIMEOUT_MS - 1)
    expect(r.getTaobaoRiskState().phase).toBe('challenge')
    await vi.advanceTimersByTimeAsync(1)

    expect(r.getTaobaoRiskState()).toEqual({
      phase: 'timeout', reason: 'timeout', catalogNumber: null, message: '等待淘宝验证超时，本次搜索跳过'
    })
    expect(await rejection).toMatchObject({ name: 'TaobaoChallengeError', message: '淘宝验证超时' })
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', false)
    expect(view.setVisibleRect).toHaveBeenLastCalledWith(null)
    expect(mockBlock).toHaveBeenCalledWith('timeout', '等待淘宝验证超时，本次搜索跳过')
    expect(mockResume).toHaveBeenCalled()
    // A normal response after a terminal state cannot reopen recovery.
    const frames = mockBroadcast.mock.calls.length
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS * 2)
    expect(mockBroadcast).toHaveBeenCalledTimes(frames)
    expect(r.getTaobaoRiskState().phase).toBe('timeout')
  })

  it('is a no-op to cancel a terminal phase', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('login')
    r.cancelTaobaoRisk('cancel')
    const frames = mockBroadcast.mock.calls.length
    const overlayCalls = mockSetOverlay.mock.calls.length

    r.cancelTaobaoRisk('timeout')
    expect(r.getTaobaoRiskState().phase).toBe('cancelled')
    expect(mockBroadcast).toHaveBeenCalledTimes(frames)
    expect(mockSetOverlay).toHaveBeenCalledTimes(overlayCalls)
  })

  it('onTaobaoBatchEnd keeps an active dialog open and only resumes in terminal phases', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('login')
    r.onTaobaoBatchEnd()
    // The batch ending must not cancel a dialog the user still needs: the
    // active search waits for recovery and then retries the catalog.
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'login', reason: 'login' })
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', true)
    expect(mockResume).not.toHaveBeenCalled()

    r.cancelTaobaoRisk('cancel')
    expect(r.getTaobaoRiskState().phase).toBe('cancelled')
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', false)
    expect(mockResume).toHaveBeenCalledTimes(1)
    r.onTaobaoBatchEnd()
    expect(mockResume).toHaveBeenCalledTimes(2)
  })

  it('does not consult login cookies for a slider dialog', async () => {
    const r = await freshRisk()
    const view = adapter(false, true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('slider')
    r.reportNormalTaobaoResponse()

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'done', reason: 'recovered' })
    expect(view.isLoggedIn).not.toHaveBeenCalled()
  })

  it('falls back to the five-minute timeout when the cookie check fails', async () => {
    const r = await freshRisk()
    const view = adapter(true)
    view.isLoggedIn.mockRejectedValue(new Error('cookie read failed'))
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    r.reportNormalTaobaoResponse()

    await vi.advanceTimersByTimeAsync(TAOBAO_RISK_TIMEOUT_MS)
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'timeout', reason: 'timeout' })
    expect(mockBlock).toHaveBeenCalledWith('timeout', '等待淘宝验证超时，本次搜索跳过')
  })

  it('does not recover when the dialog is cancelled before the cookie poll resolves', async () => {
    const r = await freshRisk()
    let resolveCookie: (value: boolean) => void = () => {}
    const cookie = new Promise<boolean>(resolve => { resolveCookie = resolve })
    const view = adapter(true)
    view.isLoggedIn.mockImplementation(() => cookie)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    r.reportNormalTaobaoResponse()

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    r.cancelTaobaoRisk('cancel')
    resolveCookie(true)
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)

    expect(r.getTaobaoRiskState().phase).toBe('cancelled')
    expect(mockBlock).toHaveBeenCalledTimes(1)
  })

  it('requires the cookie after a slider dialog is promoted to login', async () => {
    const r = await freshRisk()
    const view = adapter(false, false)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('slider')
    r.reportNormalTaobaoResponse()
    r.reportTaobaoRisk('login')

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS * 2)
    expect(r.getTaobaoRiskState().phase).toBe('login')
    expect(view.isLoggedIn).toHaveBeenCalled()

    view.isLoggedIn.mockResolvedValue(true)
    await vi.advanceTimersByTimeAsync(1500 + TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'done', reason: 'recovered' })
  })

  it('postpones recovery when a slider signal arrives during QR login', async () => {
    const r = await freshRisk()
    const view = adapter(true, true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    await vi.advanceTimersByTimeAsync(1400)
    r.reportTaobaoRisk('x5secdata')
    await vi.advanceTimersByTimeAsync(100)
    expect(r.getTaobaoRiskState().phase).toBe('login')

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState().phase).toBe('done')
  })

  it('re-arms recovery after a risk signal lands inside the quiet window', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('slider')
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(1400)
    r.reportTaobaoRisk('x5secdata')
    await vi.advanceTimersByTimeAsync(100)
    expect(r.getTaobaoRiskState().phase).toBe('challenge')

    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState().phase).toBe('done')
  })

  it('does not flip a verifying login dialog back to login', async () => {
    const r = await freshRisk()
    r.registerRiskViewAdapter(adapter(true))
    r.setTaobaoRiskBounds(BOUNDS)
    r.reportTaobaoRisk('login')
    expect(r.setTaobaoRiskBounds(BOUNDS)).toBe(true)
    expect(r.getTaobaoRiskState().phase).toBe('verifying')

    const frames = mockBroadcast.mock.calls.length
    r.reportTaobaoRisk('login')
    expect(r.getTaobaoRiskState().phase).toBe('verifying')
    expect(mockBroadcast).toHaveBeenCalledTimes(frames)
  })

  it('does not skip a newer batch when a stale dialog is cancelled', async () => {
    const r = await freshRisk()
    mockBatchId.mockReturnValue(3)
    r.reportTaobaoRisk('login')
    mockBatchId.mockReturnValue(4)

    r.cancelTaobaoRisk('cancel')
    expect(r.getTaobaoRiskState().phase).toBe('cancelled')
    expect(mockBlock).not.toHaveBeenCalled()
    expect(mockResume).toHaveBeenCalled()
  })

  it('keeps a confirmed QR login across later normal responses', async () => {
    const r = await freshRisk()
    const view = adapter(true, true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    await vi.advanceTimersByTimeAsync(1500)
    expect(view.isLoggedIn).toHaveBeenCalledTimes(1)

    // A navigation after the cookie poll must not discard the confirmation.
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'done', reason: 'recovered' })
    expect(mockBlock).not.toHaveBeenCalled()
  })

  it('lets a slider dialog recover once the view leaves the login domain', async () => {
    const r = await freshRisk()
    const view = adapter(true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('slider')
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS * 2)
    expect(r.getTaobaoRiskState().phase).toBe('challenge')

    view.isLoginUrl.mockReturnValue(false)
    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    expect(r.getTaobaoRiskState().phase).toBe('done')
  })

  it('retires a stale active dialog when a fresh batch starts', async () => {
    const r = await freshRisk()
    const view = adapter(true)
    r.registerRiskViewAdapter(view)
    r.reportTaobaoRisk('login')
    mockBatchId.mockReturnValue(1)
    const guard = r.createRiskGuard()
    const rejection = guard.promise.then(() => null, err => err as Error)

    r.onTaobaoBatchStart()

    expect(r.getTaobaoRiskState()).toMatchObject({ phase: 'cancelled', reason: 'abort' })
    expect(await rejection).toBeInstanceOf(r.TaobaoChallengeError)
    expect(mockBlock).not.toHaveBeenCalled()
    expect(mockResume).toHaveBeenCalled()
    expect(view.setVisibleRect).toHaveBeenLastCalledWith(null)
    expect(mockSetOverlay).toHaveBeenLastCalledWith('taobao-risk', false)
    guard.dispose()
    // No stale poll/timeout may reopen recovery after the dialog was retired.
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS * 2)
    expect(r.getTaobaoRiskState().phase).toBe('cancelled')
    expect(mockBlock).not.toHaveBeenCalled()
  })

  it('releases the queue on batch start when no dialog is open', async () => {
    const r = await freshRisk()
    r.onTaobaoBatchStart()
    expect(mockResume).toHaveBeenCalled()
  })

  it('returns a copy from getTaobaoRiskState', async () => {
    const r = await freshRisk()
    const snapshot = r.getTaobaoRiskState()
    snapshot.phase = 'timeout'
    expect(r.getTaobaoRiskState().phase).toBe('idle')
  })
})

describe('waitForActiveTaobaoRisk', () => {
  it('resolves immediately for idle and terminal phases', async () => {
    const r = await freshRisk()
    expect(r.isTaobaoVerificationActive()).toBe(false)
    await expect(r.waitForActiveTaobaoRisk()).resolves.toBeUndefined()

    r.reportTaobaoRisk('slider')
    r.cancelTaobaoRisk('cancel')
    expect(r.isTaobaoVerificationActive()).toBe(false)
    await expect(r.waitForActiveTaobaoRisk()).resolves.toBeUndefined()
  })

  it('waits for recovery while a dialog owns the hidden view', async () => {
    const r = await freshRisk()
    r.registerRiskViewAdapter(adapter())
    r.reportTaobaoRisk('slider')
    expect(r.isTaobaoVerificationActive()).toBe(true)

    let settled = false
    const pending = r.waitForActiveTaobaoRisk().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    r.reportNormalTaobaoResponse()
    await vi.advanceTimersByTimeAsync(TAOBAO_RECOVERY_QUIET_MS)
    await pending
    expect(settled).toBe(true)
    expect(r.getTaobaoRiskState().phase).toBe('done')
  })

  it('rejects when the user skips the dialog', async () => {
    const r = await freshRisk()
    r.reportTaobaoRisk('login')
    const pending = r.waitForActiveTaobaoRisk()
    const assertion = expect(pending).rejects.toBeInstanceOf(r.TaobaoChallengeError)
    r.cancelTaobaoRisk('cancel')
    await assertion
  })
})

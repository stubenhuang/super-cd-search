import {
  TAOBAO_RECOVERY_QUIET_MS,
  TAOBAO_RISK_CHANNEL,
  TAOBAO_RISK_TIMEOUT_MS,
  TAOBAO_RISK_MARKERS,
  isUsableTaobaoBounds,
  type RiskKind,
  type TaobaoRiskEvent,
  type TaobaoRiskPhase,
  type TaobaoViewBounds
} from '../../shared/taobao-search'
import { broadcastToWindows } from '../window-broadcast'
import { createAbortError } from '../browser/abort'
import { setListingOverlayReason } from '../listing/browser-shell'
import {
  blockTaobaoQueue,
  currentTaobaoCatalog,
  isTaobaoLoginClearing,
  isTaobaoQueueBlocked,
  pauseTaobaoQueue,
  resumeTaobaoQueue,
  taobaoBatchId
} from './queue'
import { TaobaoChallengeError } from './challenge'
import { logger } from '../logger'
import type { ResponseMeta } from './capture'

export { TaobaoChallengeError }

export interface RiskViewAdapter {
  setVisibleRect(bounds: TaobaoViewBounds | null): void
  isLoginUrl(): boolean
  /** Authoritative login check (QR-code login finishes via XHR, no navigation). */
  isLoggedIn(): Promise<boolean>
}

let adapter: RiskViewAdapter | null = null
let state: TaobaoRiskEvent = { phase: 'idle', reason: null, catalogNumber: null }
let bounds: TaobaoViewBounds | null = null
let generation = 0
/** Batch that opened the current dialog; a stale dialog must not skip a new one. */
let dialogBatch = 0
/** Sticky per dialog: a later navigation must not discard the cookie confirmation. */
let cookieConfirmed = false
let lastRiskAt = 0
let timeoutTimer: ReturnType<typeof setTimeout> | undefined
let recoveryTimer: ReturnType<typeof setTimeout> | undefined
let loginPollTimer: ReturnType<typeof setInterval> | undefined
type GuardReject = (err: unknown) => void
const guards = new Set<GuardReject>()
const recoveryWaiters = new Set<() => void>()
const terminalWaiters = new Set<(err: Error) => void>()

export function registerRiskViewAdapter(next: RiskViewAdapter | null): void {
  adapter = next
}

/** Rejects the active job as soon as a risk signal appears (or the user cancels). */
export function createRiskGuard(): { promise: Promise<never>; dispose: () => void } {
  let reject: GuardReject = () => {}
  const promise = new Promise<never>((_resolve, rej) => { reject = rej })
  guards.add(reject)
  return {
    promise,
    dispose: () => { guards.delete(reject) }
  }
}

function rejectGuards(message: string): void {
  const list = [...guards]
  guards.clear()
  for (const reject of list) reject(new TaobaoChallengeError(message))
}

function emit(): void {
  broadcastToWindows(TAOBAO_RISK_CHANNEL, state)
}

function clearTimers(): void {
  if (timeoutTimer) clearTimeout(timeoutTimer)
  if (recoveryTimer) clearTimeout(recoveryTimer)
  if (loginPollTimer) clearInterval(loginPollTimer)
  timeoutTimer = undefined
  recoveryTimer = undefined
  loginPollTimer = undefined
}

/** QR-code login sets cookies via XHR without a page navigation; poll them. */
function startLoginPoll(): void {
  if (loginPollTimer || !adapter) return
  loginPollTimer = setInterval(() => {
    void adapter?.isLoggedIn().then(loggedIn => {
      if (!loggedIn) return
      // Stop polling: repeated reports would keep postponing the quiet window.
      if (loginPollTimer) clearInterval(loginPollTimer)
      loginPollTimer = undefined
      reportNormalTaobaoResponse({}, true)
    }).catch(() => {})
  }, 1500)
}

/** All terminal paths must restore the hidden rect and the listing overlay owner. */
function finalize(phase: TaobaoRiskPhase, reason: TaobaoRiskEvent['reason'], message?: string): void {
  generation++
  clearTimers()
  adapter?.setVisibleRect(null)
  setListingOverlayReason('taobao-risk', false)
  state = { phase, reason, catalogNumber: state.catalogNumber, ...(message ? { message } : {}) }
  logger.info('taobao.risk', 'risk state finalized', { phase, reason })
  emit()
  wakeRecoveryWaiters(phase === 'done' ? null : new TaobaoChallengeError(message ?? '淘宝验证未完成'))
  // Skipping/expiring a verification ends Taobao for the batch that opened
  // this dialog; a stale dialog from an older batch must not skip a newer one.
  if ((phase === 'cancelled' || phase === 'timeout') && dialogBatch === taobaoBatchId()) {
    blockTaobaoQueue(phase, message)
  }
  resumeTaobaoQueue()
}

function wakeRecoveryWaiters(err: Error | null): void {
  if (err) {
    for (const reject of terminalWaiters) reject(err)
  } else {
    for (const resolve of recoveryWaiters) resolve()
  }
  recoveryWaiters.clear()
  terminalWaiters.clear()
}

/** Wait for a manual verification to finish so the active search can retry. */
export function waitForRiskRecovery(signal?: AbortSignal): Promise<void> {
  if (state.phase === 'done' || state.phase === 'idle') return Promise.resolve()
  if (TERMINAL_PHASES.includes(state.phase)) {
    return Promise.reject(new TaobaoChallengeError('淘宝验证未完成'))
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      recoveryWaiters.delete(resolve)
      terminalWaiters.delete(reject)
      signal?.removeEventListener('abort', onAbort)
      if (timer) clearTimeout(timer)
    }
    const onAbort = () => { cleanup(); reject(createAbortError()) }
    const timer = setTimeout(() => {
      cleanup()
      reject(new TaobaoChallengeError('等待淘宝验证超时'))
    }, TAOBAO_RISK_TIMEOUT_MS)
    recoveryWaiters.add(resolve)
    terminalWaiters.add(reject)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

const TERMINAL_PHASES: readonly TaobaoRiskPhase[] = ['done', 'cancelled', 'timeout']

/** A dialog currently owns the shared hidden view (no 拍立淘 stage may run). */
export function isTaobaoVerificationActive(): boolean {
  return state.phase !== 'idle' && !TERMINAL_PHASES.includes(state.phase)
}

/**
 * Wait out a dialog raised before a job's guard existed (e.g. a login redirect
 * during ensureReady()). Terminal phases belong to a finished/previous dialog
 * and must not reject the fresh attempt.
 */
export function waitForActiveTaobaoRisk(signal?: AbortSignal): Promise<void> {
  return isTaobaoVerificationActive() ? waitForRiskRecovery(signal) : Promise.resolve()
}

export function getTaobaoRiskState(): TaobaoRiskEvent {
  return { ...state }
}

/** Set by the renderer's dialog slot; applied only while the dialog is showing. */
export function setTaobaoRiskBounds(value: unknown): boolean {
  if (value === null) {
    bounds = null
    if (state.phase !== 'idle') adapter?.setVisibleRect(null)
    return true
  }
  if (!isUsableTaobaoBounds(value)) return false
  bounds = value
  if (state.phase === 'login' || state.phase === 'challenge' || state.phase === 'verifying') {
    adapter?.setVisibleRect(bounds)
    if (state.phase !== 'verifying') {
      state = { ...state, phase: 'verifying' }
      emit()
    }
  }
  return true
}

export function reportTaobaoRisk(kind: RiskKind, meta?: { url?: string; catalogNumber?: string | null }): void {
  // The disposed hidden view can emit late navigation/CDP signals after a
  // login-state clear. Its adapter is gone, so a dialog would have a blank
  // QR/slider slot and would pause the queue for the whole timeout window.
  if (isTaobaoLoginClearing()) {
    logger.debug('taobao.risk', 'risk signal ignored during login clear', { kind })
    return
  }
  // The hidden view can keep emitting navigation/response signals after a
  // skipped verification. A terminal phase would otherwise reopen the dialog.
  if (isTaobaoQueueBlocked()) {
    logger.debug('taobao.risk', 'risk signal ignored after batch skip', { kind })
    return
  }
  // A terminal phase is the end of the previous dialog, not an active one:
  // allow a later batch to raise a fresh login/challenge dialog.
  if (state.phase !== 'idle' && !TERMINAL_PHASES.includes(state.phase)) {
    // A repeated signal while the dialog is open restarts the quiet window.
    // Login-page responses are expected during a QR scan; only a different
    // risk kind (slider / x5sec) should postpone recovery.
    if (kind !== 'login') lastRiskAt = Date.now()
    // Login is more specific than a slider: switch the dialog text so the user
    // knows to scan the QR code instead of looking for a captcha. Gate on the
    // reason, not the phase, so a verifying dialog does not flip back to login.
    if (kind === 'login' && state.reason !== 'login') {
      state = { ...state, phase: 'login', reason: 'login', message: '请扫码登录淘宝账号' }
      emit()
      // QR-code login finishes via XHR with no navigation, so a promoted
      // slider dialog needs the cookie poll as its only recovery signal.
      startLoginPoll()
    }
    return
  }
  generation++
  dialogBatch = taobaoBatchId()
  cookieConfirmed = false
  clearTimers()
  lastRiskAt = Date.now()
  const phase: TaobaoRiskPhase = kind === 'login' ? 'login' : 'challenge'
  state = {
    phase,
    reason: kind,
    catalogNumber: meta?.catalogNumber ?? currentTaobaoCatalog(),
    message: kind === 'login' ? '请扫码登录淘宝账号' : '请手动完成滑动验证'
  }
  logger.warn('taobao.risk', 'risk signal detected', {
    kind, host: meta?.url ? hostOf(meta.url) : undefined,
    catalogNumber: state.catalogNumber, markers: TAOBAO_RISK_MARKERS.length
  })
  rejectGuards(state.message ?? '淘宝搜索需要登录或滑动验证')
  pauseTaobaoQueue()
  setListingOverlayReason('taobao-risk', true)
  if (bounds) adapter?.setVisibleRect(bounds)
  emit()
  // Only login dialogs rely on the authoritative lgc cookie poll; a slider
  // must recover from a real 拍立淘 response, not from an existing login cookie.
  if (state.reason === 'login') startLoginPoll()
  timeoutTimer = setTimeout(() => {
    if (state.phase === 'idle' || state.phase === 'done') return
    rejectGuards('淘宝验证超时')
    finalize('timeout', 'timeout', '等待淘宝验证超时，本次搜索跳过')
  }, TAOBAO_RISK_TIMEOUT_MS)
}

/**
 * A normal 拍立淘 result response (or a navigation / QR poll) starts recovery.
 * A login dialog recovers only when the authoritative lgc cookie is present:
 * leaving the login domain is not proof that the QR scan succeeded.
 */
export function reportNormalTaobaoResponse(_meta?: Partial<ResponseMeta>, loggedIn = false): void {
  if (state.phase === 'idle' || TERMINAL_PHASES.includes(state.phase)) return
  if (loggedIn) cookieConfirmed = true
  scheduleRecovery(generation)
}

function scheduleRecovery(atGeneration: number, delayMs = TAOBAO_RECOVERY_QUIET_MS): void {
  if (recoveryTimer) clearTimeout(recoveryTimer)
  recoveryTimer = setTimeout(() => {
    confirmRecovery(atGeneration)
  }, delayMs)
}

function confirmRecovery(atGeneration: number): void {
  if (generation !== atGeneration || TERMINAL_PHASES.includes(state.phase)) return
  const quietFor = TAOBAO_RECOVERY_QUIET_MS - (Date.now() - lastRiskAt)
  // A risk signal inside the quiet window must not abandon recovery silently;
  // re-arm for the remaining time. The cookie flag is sticky per dialog, so a
  // later navigation cannot overwrite a confirmed QR login.
  if (quietFor > 0) {
    scheduleRecovery(atGeneration, quietFor)
    return
  }
  // Read the current reason: a slider dialog can be promoted to login while
  // this timer is pending, in which case only the cookie poll can recover it.
  if (state.reason === 'login') {
    if (!cookieConfirmed) return
  } else if (adapter?.isLoginUrl()) return
  finalize('done', 'recovered', '验证完成，继续淘宝搜索')
}

export function cancelTaobaoRisk(reason: 'cancel' | 'timeout' | 'abort'): void {
  if (state.phase === 'idle' || TERMINAL_PHASES.includes(state.phase)) return
  rejectGuards('淘宝验证已取消')
  const phase: TaobaoRiskPhase = reason === 'timeout' ? 'timeout' : 'cancelled'
  finalize(phase, reason, reason === 'timeout' ? '等待淘宝验证超时' : '已跳过淘宝验证')
}

/** Batch cancellation/end must never leave a paused queue or a visible view. */
/** Batch end must never tear down a dialog the user still needs (login/slider). */
export function onTaobaoBatchEnd(): void {
  if (state.phase === 'idle' || TERMINAL_PHASES.includes(state.phase)) resumeTaobaoQueue()
}

/**
 * A fresh Taobao-enabled batch retires a dialog left open by the previous one:
 * its timers, pause and guards belong to the old batch, not to the new jobs.
 */
export function onTaobaoBatchStart(): void {
  if (state.phase !== 'idle' && !TERMINAL_PHASES.includes(state.phase)) {
    // Reject the old batch's guards before retiring its timers, so a stale
    // timeout cannot later reject a guard owned by the new batch.
    rejectGuards('新一轮搜索已开始')
    finalize('cancelled', 'abort', '新一轮搜索已开始，旧验证窗口已收起')
    return
  }
  resumeTaobaoQueue()
}

function hostOf(raw: string): string {
  try { return new URL(raw).hostname } catch { return 'invalid' }
}

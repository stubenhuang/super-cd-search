import { session } from 'electron'
import { TAOBAO_SEARCH_PARTITION, type TaobaoLoginClearResult } from '../../shared/taobao-search'
import { errorMessage } from '../../shared/utils'
import { withTimeout } from '../browser/abort'
import { logger } from '../logger'
import { beginTaobaoLoginClear, drainTaobaoQueue, endTaobaoLoginClear, taobaoQueueState } from './queue'
import { getTaobaoRiskState } from './risk'
import { disposeTaobaoSession, isTaobaoSessionViewShown } from './session-view'

const TAG = 'taobao.login'
/** Bounds the IPC reply; the session lock is bound to the storage clear itself. */
const CLEAR_TIMEOUT_MS = 30_000
const ACTIVE_RISK_PHASES = ['login', 'challenge', 'verifying']

/** A live search, verification dialog or list page owns the hidden view. */
function sessionInUse(): boolean {
  const queue = taobaoQueueState()
  // phaseOne only counts the chain's official-API text sources; it never owns
  // the 拍立淘 view, so it must not refuse a clear (see taobaoSessionBusy()).
  return queue.active || queue.pending > 0 || queue.paused ||
    ACTIVE_RISK_PHASES.includes(getTaobaoRiskState().phase) || isTaobaoSessionViewShown()
}

/**
 * Drop only the local 拍立淘 login state, leaving cached search results alone.
 * Destroy the shared hidden view first: its page and CDP capture still hold
 * the session in memory, so clearing the partition underneath a live view
 * would leave a logged-in page behind. The next search recreates the view and
 * asks for a QR login again.
 *
 * The queue is locked until clearStorageData() settles: a batch still in its
 * text sources may enqueue a 拍立淘 job at any moment, and the removal must
 * never delete cookies out from under a freshly created view. New jobs are
 * rejected (not parked) while locked, so even a stalled Chromium removal
 * cannot hang a batch; the reply has its own 30s bound.
 */
export async function clearTaobaoLoginState(): Promise<TaobaoLoginClearResult> {
  if (sessionInUse()) {
    logger.debug(TAG, 'login clear refused while session is in use')
    return 'busy'
  }
  if (!beginTaobaoLoginClear()) {
    logger.debug(TAG, 'login clear refused while another clear owns the session')
    return 'busy'
  }
  let storageClear: Promise<void> | null = null
  try {
    disposeTaobaoSession()
    const ses = session.fromPartition(TAOBAO_SEARCH_PARTITION)
    // No options: clear all storage types (cookies, localstorage, indexdb,
    // serviceworkers, ...) and quotas on this partition only.
    storageClear = ses.clearStorageData()
    await withTimeout(() => storageClear!, CLEAR_TIMEOUT_MS, '清除淘宝登录态超时')
    // Authenticated Taobao HTML/JS can survive in the HTTP cache. Fire and
    // forget: a stuck/failed cache cleanup is not a failed login clear and
    // must never block the reply or fail held jobs.
    void ses.clearCache().catch(err =>
      logger.warn(TAG, 'taobao HTTP cache clear failed', { error: errorMessage(err) }))
    logger.info(TAG, 'taobao search login state cleared', { partition: TAOBAO_SEARCH_PARTITION })
    return 'ok'
  } catch (err) {
    logger.warn(TAG, 'failed to clear taobao login state', { error: errorMessage(err) })
    drainTaobaoQueue('login-clear-failed')
    return 'failed'
  } finally {
    if (storageClear) void storageClear.catch(() => {}).finally(endTaobaoLoginClear)
    else endTaobaoLoginClear()
  }
}

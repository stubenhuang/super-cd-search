import { session } from 'electron'
import { TAOBAO_SEARCH_PARTITION, type TaobaoLoginClearResult } from '../../shared/taobao-search'
import { errorMessage } from '../../shared/utils'
import { withTimeout } from '../browser/abort'
import { logger } from '../logger'
import { beginTaobaoLoginClear, drainTaobaoQueue, endTaobaoLoginClear, taobaoQueueState } from './queue'
import { getTaobaoRiskState } from './risk'
import { disposeTaobaoSession, isTaobaoSessionViewShown } from './session-view'

const TAG = 'taobao.login'
/** Hard bound for the whole clear AND the session lock, not just the IPC reply. */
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
 * The queue is locked for the whole clear: a batch that is still in its text
 * sources may enqueue a 拍立淘 job at any moment, and clearStorageData() must
 * never delete cookies out from under a freshly created view.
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
  try {
    disposeTaobaoSession()
    const ses = session.fromPartition(TAOBAO_SEARCH_PARTITION)
    await withTimeout(async () => {
      // No options: clear all storage types (cookies, localstorage, indexdb,
      // serviceworkers, ...) and quotas on this partition only.
      await ses.clearStorageData()
      // Authenticated Taobao HTML/JS can survive in the HTTP cache. This is
      // best effort: a cache failure must not claim the login state remained.
      await ses.clearCache().catch(err =>
        logger.warn(TAG, 'taobao HTTP cache clear failed', { error: errorMessage(err) }))
    }, CLEAR_TIMEOUT_MS, '清除淘宝登录态超时')
    logger.info(TAG, 'taobao search login state cleared', { partition: TAOBAO_SEARCH_PARTITION })
    return 'ok'
  } catch (err) {
    logger.warn(TAG, 'failed to clear taobao login state', { error: errorMessage(err) })
    // A timed-out Chromium removal may still be in flight. Drop the jobs held
    // by the lock so their batch fails fast instead of hanging, and the lock
    // never wedges the queue (the watchdog above bounds both).
    drainTaobaoQueue('login-clear-failed')
    return 'failed'
  } finally {
    endTaobaoLoginClear()
  }
}

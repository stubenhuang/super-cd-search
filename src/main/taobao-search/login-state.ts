import { session } from 'electron'
import { TAOBAO_SEARCH_PARTITION, type TaobaoLoginClearResult } from '../../shared/taobao-search'
import { errorMessage } from '../../shared/utils'
import { withTimeout } from '../browser/abort'
import { logger } from '../logger'
import { beginTaobaoLoginClear, endTaobaoLoginClear, taobaoQueueState } from './queue'
import { getTaobaoRiskState } from './risk'
import { disposeTaobaoSession, isTaobaoSessionViewShown } from './session-view'

const TAG = 'taobao.login'
const CLEAR_TIMEOUT_MS = 10_000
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
  // beginTaobaoLoginClear() also refuses a second click while a stalled clear
  // still owns the session (the timeout below only bounds the IPC reply).
  if (sessionInUse() || !beginTaobaoLoginClear()) {
    logger.debug(TAG, 'login clear refused while session is in use')
    return 'busy'
  }
  let clearWork: Promise<void> | null = null
  try {
    disposeTaobaoSession()
    const ses = session.fromPartition(TAOBAO_SEARCH_PARTITION)
    clearWork = (async () => {
      // No options: clear all storage types (cookies, localstorage, indexdb,
      // serviceworkers, ...) and quotas on this partition only.
      await ses.clearStorageData()
      // Authenticated Taobao HTML/JS can survive in the HTTP cache; the button
      // promises to clear the local login state, not just its cookies.
      await ses.clearCache()
    })()
    await withTimeout(() => clearWork!, CLEAR_TIMEOUT_MS, '清除淘宝登录态超时')
    logger.info(TAG, 'taobao search login state cleared', { partition: TAOBAO_SEARCH_PARTITION })
    return 'ok'
  } catch (err) {
    logger.warn(TAG, 'failed to clear taobao login state', { error: errorMessage(err) })
    return 'failed'
  } finally {
    // Keep the lock until Chromium's browsing-data removal settles, even when
    // the IPC reply already timed out: no job may create the view before then.
    if (clearWork) void clearWork.catch(() => {}).finally(endTaobaoLoginClear)
    else endTaobaoLoginClear()
  }
}

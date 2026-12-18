import { session } from 'electron'
import { TAOBAO_SEARCH_PARTITION, type TaobaoLoginClearResult } from '../../shared/taobao-search'
import { errorMessage } from '../../shared/utils'
import { withTimeout } from '../browser/abort'
import { logger } from '../logger'
import { beginTaobaoLoginClear, drainTaobaoQueue, endTaobaoLoginClear, taobaoQueueState } from './queue'
import { getTaobaoRiskState } from './risk'
import { disposeTaobaoSession, isTaobaoSessionViewShown } from './session-view'

const TAG = 'taobao.login'
/** Bounds the storage clear reply; the lock also waits for the HTTP cache work. */
const CLEAR_TIMEOUT_MS = 30_000
/** Best-effort HTTP cache cleanup, bounded separately from the login state. */
const CACHE_CLEAR_TIMEOUT_MS = 10_000
/** Absolute ceiling for the lock when Chromium's removal never settles. */
const CLEAR_LOCK_TIMEOUT_MS = 60_000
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
 * The queue is locked until both removals settle: a batch still in its text
 * sources may enqueue a 拍立淘 job at any moment, and the removal must never
 * delete cookies or authenticated HTML out from under a new view. New jobs are
 * rejected (not parked) while locked, so a slow removal cannot hang a batch;
 * the reply and the lock both have their own deadlines.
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
  let released = false
  let lockTimer: ReturnType<typeof setTimeout> | undefined
  const releaseLock = () => {
    if (released) return
    released = true
    if (lockTimer) clearTimeout(lockTimer)
    endTaobaoLoginClear()
  }
  lockTimer = setTimeout(() => {
    logger.warn(TAG, 'login clear lock watchdog fired', { timeoutMs: CLEAR_LOCK_TIMEOUT_MS })
    drainTaobaoQueue('login-clear-watchdog')
    releaseLock()
  }, CLEAR_LOCK_TIMEOUT_MS)

  let storageClear: Promise<void> | null = null
  let cacheClearDone: Promise<void> | null = null
  try {
    disposeTaobaoSession()
    const ses = session.fromPartition(TAOBAO_SEARCH_PARTITION)
    // No options: clear all storage types (cookies, localstorage, indexdb,
    // serviceworkers, ...) and quotas on this partition only.
    storageClear = ses.clearStorageData()
    await withTimeout(() => storageClear!, CLEAR_TIMEOUT_MS, '清除淘宝登录态超时')
    // Authenticated Taobao HTML/JS can survive in the HTTP cache. Keep the
    // lock until this finishes too, but a failure/timeout is only a warning:
    // the login cookies are already gone, so the result stays 'ok'.
    cacheClearDone = withTimeout(() => ses.clearCache(), CACHE_CLEAR_TIMEOUT_MS, '淘宝 HTTP 缓存清理超时')
      .catch(err => logger.warn(TAG, 'taobao HTTP cache clear failed', { error: errorMessage(err) }))
    await cacheClearDone
    logger.info(TAG, 'taobao search login state cleared', { partition: TAOBAO_SEARCH_PARTITION })
    return 'ok'
  } catch (err) {
    logger.warn(TAG, 'failed to clear taobao login state', { error: errorMessage(err) })
    drainTaobaoQueue('login-clear-failed')
    return 'failed'
  } finally {
    const pending: Promise<unknown>[] = []
    if (storageClear) pending.push(storageClear.catch(() => {}))
    if (cacheClearDone) pending.push(cacheClearDone)
    void Promise.all(pending).finally(releaseLock)
  }
}

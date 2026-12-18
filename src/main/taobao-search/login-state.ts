import { session } from 'electron'
import { TAOBAO_SEARCH_PARTITION, type TaobaoLoginClearResult } from '../../shared/taobao-search'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import { taobaoQueueState } from './queue'
import { getTaobaoRiskState } from './risk'
import { disposeTaobaoSession, isTaobaoSessionViewShown } from './session-view'

const TAG = 'taobao.login'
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
 */
export async function clearTaobaoLoginState(): Promise<TaobaoLoginClearResult> {
  if (sessionInUse()) {
    logger.debug(TAG, 'login clear refused while session is in use')
    return 'busy'
  }
  disposeTaobaoSession()
  try {
    // No options: clear all storage types (cookies, localstorage, indexdb,
    // serviceworkers, ...) and quotas on this partition only.
    await session.fromPartition(TAOBAO_SEARCH_PARTITION).clearStorageData()
    logger.info(TAG, 'taobao search login state cleared', { partition: TAOBAO_SEARCH_PARTITION })
    return 'ok'
  } catch (err) {
    logger.warn(TAG, 'failed to clear taobao login state', { error: errorMessage(err) })
    return 'failed'
  }
}

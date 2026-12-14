import { TAOBAO_BACK_ACTION_URL } from '../../shared/taobao-search'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'
import { cdp, ensureAttached, type DebuggerLike } from './cdp'

const TAG = 'taobao.list'
const BUTTON_ID = '__scd_taobao_list_back__'
const ACTION_PATH = new URL(TAOBAO_BACK_ACTION_URL).pathname
const RETRY_DELAYS_MS = [200, 400]

/**
 * The native WebContentsView's hit region swallows the DOM top bar's mouse
 * events even when its bounds are clamped away from the bar. Render the back
 * control INSIDE that view instead. `window.open` is the bridge back to the
 * main process: `setWindowOpenHandler` recognises the action URL, denies the
 * window and steps the view's history. CDP evaluation is unaffected by the
 * page's CSP, and the listener is added via DOM APIs, not inline handlers.
 * A MutationObserver re-appends the button after an SPA render wipes the body.
 */
const INJECT_EXPRESSION = `(function () {
  if (!document.body) return { ok: false, reason: 'no-body' };
  var id = ${JSON.stringify(BUTTON_ID)};
  var url = ${JSON.stringify(TAOBAO_BACK_ACTION_URL)};
  function ensure() {
    var btn = document.getElementById(id);
    if (!btn) {
      btn = document.createElement('button');
      btn.id = id;
      btn.type = 'button';
      btn.textContent = '← 返回列表页';
      btn.style.cssText = 'position:fixed;top:10px;left:10px;z-index:2147483647;' +
        'padding:9px 15px;border:1px solid #555c6b;border-radius:8px;' +
        'background:#1c1f26;color:#fff;font:600 13px sans-serif;cursor:pointer;' +
        'box-shadow:0 2px 10px rgba(0,0,0,.35)';
      btn.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        window.open(url, '_blank');
      });
    }
    if (btn.parentNode !== document.body) document.body.appendChild(btn);
    return btn;
  }
  ensure();
  if (!window.__scdBackObserver || window.__scdBackObservedBody !== document.body) {
    if (window.__scdBackObserver) window.__scdBackObserver.disconnect();
    window.__scdBackObserver = new MutationObserver(function () { ensure(); });
    window.__scdBackObserver.observe(document.body, { childList: true, subtree: true });
    window.__scdBackObservedBody = document.body;
  }
  return { ok: true };
})()`

const REMOVE_EXPRESSION = `(function () {
  if (window.__scdBackObserver) {
    window.__scdBackObserver.disconnect();
    window.__scdBackObserver = null;
    window.__scdBackObservedBody = null;
  }
  var btn = document.getElementById(${JSON.stringify(BUTTON_ID)});
  if (btn) btn.remove();
  return { ok: true };
})()`

interface EvalResult {
  result?: { value?: { ok?: boolean } }
  exceptionDetails?: unknown
}

async function evaluate(dbg: DebuggerLike, expression: string): Promise<boolean> {
  const response = await cdp(dbg, 'Runtime.evaluate', {
    expression, returnByValue: true, userGesture: false
  }) as EvalResult
  return response?.result?.value?.ok === true && !response.exceptionDetails
}

/** Any URL under the reserved action path must be denied, even if malformed. */
function actionUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || parsed.hash) return null
    return parsed.hostname.toLowerCase() === 's.taobao.com' ? parsed : null
  } catch {
    return null
  }
}

export function isBackActionPath(raw: string): boolean {
  const parsed = actionUrl(raw)
  return !!parsed && parsed.pathname.startsWith(ACTION_PATH)
}

export function isBackActionUrl(raw: string): boolean {
  const parsed = actionUrl(raw)
  return !!parsed && parsed.pathname.replace(/\/$/, '') === ACTION_PATH
}

/**
 * Bounded retry: the parked result page has no later did-finish-load, so a
 * single CDP failure would leave the dialog with no mouse back control.
 * `stillOwned` is rechecked between attempts (the dialog may close meanwhile).
 */
export async function injectListBackButton(
  dbg: DebuggerLike | null,
  stillOwned: () => boolean = () => true,
  delays: readonly number[] = RETRY_DELAYS_MS
): Promise<boolean> {
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (!stillOwned() || !dbg || !ensureAttached(dbg)) return false
    try {
      if (await evaluate(dbg, INJECT_EXPRESSION)) {
        logger.debug(TAG, 'in-page back button injected', { attempt })
        return true
      }
      logger.debug(TAG, 'in-page back button injection deferred', { attempt })
    } catch (err) {
      // A target swap can reject the first CDP call; keep the bounded retries.
      logger.warn(TAG, 'in-page back button injection failed', { error: errorMessage(err), attempt })
    }
    const delay = delays[attempt]
    if (delay === undefined) break
    await new Promise(resolve => setTimeout(resolve, delay))
  }
  logger.warn(TAG, 'in-page back button injection exhausted')
  return false
}

export async function removeListBackButton(dbg: DebuggerLike | null): Promise<void> {
  if (!dbg || !ensureAttached(dbg)) return
  try { await evaluate(dbg, REMOVE_EXPRESSION) }
  catch (err) { logger.warn(TAG, 'in-page back button removal failed', { error: errorMessage(err) }) }
}

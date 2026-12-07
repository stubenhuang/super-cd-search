import { app, dialog, type WebContents } from 'electron'
import {
  isValidFeishuFileToken,
  type ListingCoverContext,
  type ListingCoverProgress,
  type ListingCoverProgressPhase,
  type ListingCoverProgressReason
} from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { COVER_MAX_SIDE, squareCoverImage } from '../feishu/cover-square'
import { loadAttachmentImage } from '../feishu/attachment-image'
import { fetchImageBuffer } from '../image'
import { logger } from '../logger'

/**
 * Zero-disk cover injection for the 上架 (publish) WebContentsView tabs.
 *
 * We intercept the native file chooser via CDP, resolve the product's CURRENT
 * cover source from Feishu (see `CoverSourceResolver`), fetch its bytes in
 * memory and build a `File` directly inside the page context with `atob` ->
 * `Uint8Array` -> `File` -> `DataTransfer` -> `input.files`. Whatever the
 * source is, the bytes are squared 1:1 before injection (`squareForInjection`),
 * using the same padding algorithm as the 入库 upload so the publish cover
 * matches the image stored in Feishu. No image file is ever written to disk and
 * the userData/image-cache is bypassed entirely.
 *
 * Only the FIRST upload of a page/product is intercepted. Once that chooser
 * has been handled the interception stays OFF, so every later image opens the
 * browser's own file picker (the user's second image is a local one). The quota
 * is re-armed by `resetCoverAutoFill()` on navigation/reload and whenever the
 * 上架 workspace switches to another product.
 *
 * Note on the File System Access API: `window.showOpenFilePicker()` does not
 * emit `Page.fileChooserOpened`, so this module is simply never involved and
 * the browser's own picker appears. If a chooser-like event does arrive we
 * degrade to the `dialog.showOpenDialog` fallback below.
 */

const TAG = 'listing.cover'
const PROTOCOL_VERSION = '1.3'
const CDP_TIMEOUT_MS = 20000
/** Hard budget for the current-row cover lookup; a slow Feishu read must not hold the chooser. */
const COVER_SOURCE_TIMEOUT_MS = 2000
const RECONNECT_DELAY_MS = 250
/** Leave the native dialog usable long enough for a manual retry, then re-arm. */
const FAILED_REARM_DELAY_MS = 8000
const MAX_RECONNECT_ATTEMPTS = 5

/** Minimal structural view of Electron's `Debugger`; sandbox views may expose less. */
interface DebuggerLike {
  attach(protocolVersion?: string): void
  detach(): void
  isAttached(): boolean
  sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

export type CoverContextProvider = (tabId: string) => ListingCoverContext | null

/** Optional, injected by browser-shell so this module never imports the IPC layer. */
export type CoverProgressEmitter = (progress: ListingCoverProgress) => void

/** Authoritative cover cells of the current Feishu row for one catalog number. */
export interface CoverSource {
  attachmentToken: string | null
  coverUrl: string | null
}

/** `undefined` means the lookup is unavailable/ambiguous; keep the bound context. */
export type CoverSourceResolver = (catalogNumber: string) => Promise<CoverSource | undefined>

interface ChooserParams {
  frameId?: string
  mode?: string
  backendNodeId?: number
}

interface InjectResult {
  ok?: boolean
  reason?: string
  name?: string
  size?: number
}

interface InjectorState {
  wc: WebContents
  tabId: string
  getContext: CoverContextProvider
  dbg: DebuggerLike
  disposed: boolean
  handling: boolean
  /** Spent after the first chooser of this page/product; keeps the native
   *  picker available for every later upload. Reset on navigation/product switch. */
  autoCoverUsed: boolean
  /** A reset arrived mid-chooser; applied in that chooser's finally block. */
  resetRequested: boolean
  listenersReady: boolean
  interceptEnabled: boolean
  /** `cancel` is experimental; remember once a target rejects it. */
  cancelSupported: boolean
  /** Bounded so a debugger that keeps detaching cannot spin forever. */
  reconnectAttempts: number
  rearmTimer?: ReturnType<typeof setTimeout>
  /** Set by browser-shell; absent in tests and in sandboxed views. */
  onProgress?: CoverProgressEmitter
  /** Set by browser-shell; resolves the current Feishu row at chooser time. */
  resolveCoverSource?: CoverSourceResolver
  onMessage: (...args: unknown[]) => void
  onDetach: (...args: unknown[]) => void
}

/** One state per WebContents (each tab owns its own `wc.debugger`). */
const injectors = new WeakMap<WebContents, InjectorState>()
/** Tab-id index: a product switch has no WebContents handle to look up. */
const injectorsByTab = new Map<string, InjectorState>()

/** Monotonic id so consecutive choosers in one tab never share a progress run. */
let progressSeq = 0

function debuggerOf(wc: WebContents): DebuggerLike | null {
  try {
    // Double-cast so this stays type-safe even if the installed Electron d.ts
    // does not declare `webContents.debugger` (sandbox views may lack it).
    const raw = (wc as unknown as { debugger?: unknown }).debugger
    const dbg = raw as DebuggerLike | undefined
    if (!dbg || typeof dbg.attach !== 'function' || typeof dbg.sendCommand !== 'function') return null
    return dbg
  } catch {
    return null
  }
}

function isAlive(wc: WebContents): boolean {
  try {
    return !wc.isDestroyed()
  } catch {
    return false
  }
}

/** Bounded wrapper so a hung renderer can never leave a chooser pending forever. */
async function cdp(
  dbg: DebuggerLike,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`CDP ${method} timed out`)), CDP_TIMEOUT_MS)
    })
    // Chromium rejects a falsy session id with "Empty session id is not
    // allowed" (production logs from the 闲鱼 publish page). Electron reports
    // the root target's sessionId as undefined or '', so forward the third
    // argument only for a real flattened (OOPIF) session.
    const command = sessionId
      ? dbg.sendCommand(method, params, sessionId)
      : dbg.sendCommand(method, params)
    return await Promise.race([command, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname
  } catch {
    return 'invalid'
  }
}

/**
 * Refresh the bound context from the CURRENT Feishu row at chooser time. The
 * renderer's summary can lag behind a re-archive (5-minute caches, SWR,
 * untrusted reads), which is exactly how an old CDN cover or an old attachment
 * token reaches the injector. The lookup is bounded and never throws: on a
 * timeout, a failure or `undefined` we keep the context untouched and follow
 * the exact same path as before.
 *
 * A shallow copy is essential: `getListingCoverContext` returns the very object
 * held by the IPC layer, so mutating it would leak one chooser's lookup into
 * other tabs and later uploads. Both fields are replaced together — keeping a
 * stale coverUrl alongside a fresh token would inject the old CDN image if the
 * attachment download happened to fail.
 */
async function resolveCoverSourceForChooser(
  state: InjectorState,
  context: ListingCoverContext
): Promise<ListingCoverContext> {
  const resolve = state.resolveCoverSource
  if (!resolve || !context.catalogNumber) return context
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pending = Promise.resolve()
      .then(() => resolve(context.catalogNumber))
      .catch(err => {
        logger.warn(TAG, 'cover source lookup threw', {
          tabId: state.tabId, error: errorMessage(err)
        })
        return undefined
      })
    const source = await Promise.race([
      pending,
      new Promise<undefined>(r => {
        timer = setTimeout(() => r(undefined), COVER_SOURCE_TIMEOUT_MS)
      })
    ])
    if (!source || typeof source !== 'object') return context
    const rawUrl = typeof source.coverUrl === 'string' ? source.coverUrl.trim() : ''
    return {
      ...context,
      attachmentToken: isValidFeishuFileToken(source.attachmentToken) ? source.attachmentToken : null,
      coverUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl.slice(0, 2048) : null
    }
  } catch (err) {
    logger.warn(TAG, 'cover source resolution failed', {
      tabId: state.tabId, error: errorMessage(err)
    })
    return context
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The publish cover must be 1:1, just like the bytes 入库 writes to Feishu.
 * Reuse `squareCoverImage` (cap 800, centered white padding, JPEG q90) for both
 * the attachment and the URL path. An attachment that is already square and
 * within the size cap keeps its original bytes: it was encoded once by the same
 * algorithm on upload, so re-encoding would only lose quality. Any decode or
 * encode failure falls back to the untouched bytes and mime type.
 */
function squareForInjection(
  image: { buffer: Buffer; mimeType: string }
): { buffer: Buffer; mimeType: string } {
  try {
    const squared = squareCoverImage(image.buffer, COVER_MAX_SIDE)
    if (!squared || (!squared.resized && !squared.padded)) return image
    logger.debug(TAG, 'cover squared for injection', {
      width: squared.width, height: squared.height, side: squared.side, bytes: squared.bytes.length
    })
    return { buffer: squared.bytes, mimeType: squared.mimeType }
  } catch (err) {
    logger.warn(TAG, 'cover squaring failed, using original bytes', { error: errorMessage(err) })
    return image
  }
}

function normalizeMimeType(raw: string): string {
  const base = String(raw || '').split(';')[0].trim().toLowerCase()
  if (/^image\/(png|gif|webp|jpeg|jpg)$/.test(base)) return base === 'image/jpg' ? 'image/jpeg' : base
  return 'image/jpeg'
}

function coverExtension(mimeType: string): string {
  if (mimeType.includes('png')) return 'png'
  if (mimeType.includes('webp')) return 'webp'
  if (mimeType.includes('gif')) return 'gif'
  return 'jpg'
}

/** catalogNumber with / \\ : * ? " < > | replaced by '-' plus a mime-based extension. */
function coverFileName(catalogNumber: string, mimeType: string): string {
  const cleaned = String(catalogNumber ?? '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[\u0000-\u001f]/g, '-')
    .trim()
    .slice(0, 120)
  return `${cleaned || 'cover'}.${coverExtension(mimeType)}`
}

/**
 * Runs in the PAGE context with `this` bound to the <input type=file>. The
 * synthetic `input`/`change` events have isTrusted=false, which is why a
 * dialog fallback exists for sites that insist on trusted events.
 */
const INJECT_FUNCTION = `function (payload) {
  try {
    var input = this;
    if (!input || input.tagName !== 'INPUT') return { ok: false, reason: 'not-an-input' };
    var bin = atob(payload.base64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var file = new File([bytes], payload.name, {
      type: payload.mimeType,
      lastModified: payload.lastModifiedMs
    });
    var dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, name: file.name, size: file.size };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}`

function ensureAttached(state: InjectorState): boolean {
  const dbg = state.dbg
  try {
    if (!dbg.isAttached()) dbg.attach(PROTOCOL_VERSION)
  } catch (err) {
    logger.warn(TAG, 'CDP attach failed; cover injection unavailable', {
      tabId: state.tabId,
      error: errorMessage(err)
    })
    return false
  }
  if (!state.listenersReady) {
    try {
      dbg.on('message', state.onMessage)
      dbg.on('detach', state.onDetach)
      state.listenersReady = true
    } catch (err) {
      logger.warn(TAG, 'failed to register debugger listeners', {
        tabId: state.tabId,
        error: errorMessage(err)
      })
      return false
    }
  }
  return true
}

async function enableIntercept(state: InjectorState): Promise<void> {
  if (state.disposed || !isAlive(state.wc)) return
  if (!ensureAttached(state)) return
  try {
    await cdp(state.dbg, 'Page.enable')
  } catch (err) {
    logger.warn(TAG, 'Page.enable failed', { tabId: state.tabId, error: errorMessage(err) })
  }
  // callFunctionOn works without Runtime.enable, but enabling it is cheap and
  // makes execution-context resolution deterministic across Chromium builds.
  try {
    await cdp(state.dbg, 'Runtime.enable')
  } catch (err) {
    logger.warn(TAG, 'Runtime.enable unavailable', { tabId: state.tabId, error: errorMessage(err) })
  }
  // Some Chromium builds only resolve backendNodeId when the DOM agent is
  // enabled. Events it emits are ignored by onMessage (method filter).
  try {
    await cdp(state.dbg, 'DOM.enable')
  } catch (err) {
    logger.warn(TAG, 'DOM.enable unavailable', { tabId: state.tabId, error: errorMessage(err) })
  }
  // The quota is spent: keep interception OFF so the second and later uploads
  // open the browser's native picker. Only resetCoverAutoFill() may re-arm it.
  if (state.autoCoverUsed) {
    try {
      await cdp(state.dbg, 'Page.setInterceptFileChooserDialog', { enabled: false })
    } catch {
      // Already off — native pickers work either way.
    }
    state.interceptEnabled = false
    return
  }
  try {
    // Parameter name is `enabled` (NOT `enable`) or CDP returns Invalid parameters.
    await cdp(state.dbg, 'Page.setInterceptFileChooserDialog', { enabled: true })
    state.interceptEnabled = true
    state.reconnectAttempts = 0
    logger.debug(TAG, 'file chooser interception enabled', { tabId: state.tabId })
  } catch (err) {
    state.interceptEnabled = false
    logger.warn(TAG, 'failed to enable file chooser interception', {
      tabId: state.tabId,
      error: errorMessage(err)
    })
  }
}

function scheduleRearm(state: InjectorState, delayMs: number): void {
  if (state.disposed) return
  // A spent quota must never be re-armed by a retry/reconnect timer: that would
  // swallow the native dialog for the user's second image.
  if (state.autoCoverUsed) {
    if (state.rearmTimer !== undefined) clearTimeout(state.rearmTimer)
    state.rearmTimer = undefined
    return
  }
  // No attempt cap here: a failed chooser must always be re-armed (the natural
  // fallback is the native dialog, which is still usable). The cap below only
  // bounds automatic detach/re-attach loops.
  if (state.rearmTimer !== undefined) clearTimeout(state.rearmTimer)
  state.rearmTimer = setTimeout(() => {
    state.rearmTimer = undefined
    if (state.disposed || !isAlive(state.wc)) return
    void enableIntercept(state).catch((err: unknown) => {
      logger.warn(TAG, 'reconnect failed', { tabId: state.tabId, error: errorMessage(err) })
    })
  }, delayMs)
}

/**
 * PENDING CLEANUP — chosen strategy and accepted risks.
 * ---------------------------------------------------------------------------
 * `Page.setInterceptFileChooserDialog({ enabled: true })` makes Chromium hold
 * the chooser's `SelectFileDialog::Listener`. Our in-memory injection uses
 * `Runtime.callFunctionOn` and therefore never resolves that listener; the
 * usual Puppeteer trick `DOM.setFileInputFiles({ files: [] })` is unreliable
 * and does not refill/clear `input.files`, so it cannot be the main path.
 *
 * Chosen strategy: after EVERY chooser we turn interception OFF. The OFF
 * transition releases the browser-side pending dialog state; we also pass the
 * optional/experimental `cancel: true` so newer Chromium cancels it outright
 * instead of resuming a native picker. Unlike the old behaviour, we do NOT
 * turn it back on: only the first upload per page/product is auto-filled, and
 * `resetCoverAutoFill()` on navigation/reload or a product switch re-arms a
 * fresh interception. Every later chooser therefore goes straight to the
 * browser's native file picker.
 *
 * Risks (documented, accepted):
 *  - `cancel` is experimental; targets that reject it fall back to a plain
 *    `{ enabled: false }` and we log a warning once per tab.
 *  - There is a few-millisecond window where interception is off; a chooser
 *    opened exactly then goes native instead of being injected (still usable).
 *  - On builds that ignore `cancel`, disabling may briefly surface the native
 *    picker for the current pending chooser. The window is tiny and the
 *    input/change events were already dispatched, so the upload is unaffected.
 *  - Synthetic events have isTrusted=false; sites that require a trusted event
 *    are covered by the showOpenDialog + DOM.setFileInputFiles fallback.
 *  - A chooser that fails completely still consumes the quota: the user picked
 *    (or will pick) their first image manually, so later uploads stay native.
 */
async function settlePendingChooser(state: InjectorState, rearmNow: boolean): Promise<void> {
  if (state.disposed) return
  const dbg = state.dbg
  // (1) Best-effort explicit cancellation of the held
  // SelectFileDialog::Listener. `cancel` has no effect when `enabled` is false
  // on some Chromium builds, so cancel while still enabled. Unsupported
  // builds reject the param and we remember that for subsequent choosers.
  if (state.cancelSupported) {
    try {
      await cdp(dbg, 'Page.setInterceptFileChooserDialog', { enabled: true, cancel: true })
    } catch (err) {
      state.cancelSupported = false
      logger.warn(TAG, 'cancel-assisted cleanup unsupported; using plain disable', {
        tabId: state.tabId,
        error: errorMessage(err)
      })
    }
  }
  // (2) The chosen strategy: briefly turn interception OFF. This releases the
  // browser-side pending dialog state regardless of whether (1) was honoured.
  try {
    await cdp(dbg, 'Page.setInterceptFileChooserDialog', { enabled: false })
  } catch (err) {
    logger.warn(TAG, 'failed to disable file chooser interception', {
      tabId: state.tabId,
      error: errorMessage(err)
    })
  }

  if (!rearmNow) {
    state.interceptEnabled = false
    if (state.autoCoverUsed) {
      logger.debug(TAG, 'auto cover consumed; interception stays off for this page', { tabId: state.tabId })
      return
    }
    logger.warn(TAG, 'interception left off so the native file dialog can appear', { tabId: state.tabId })
    scheduleRearm(state, FAILED_REARM_DELAY_MS)
    return
  }

  try {
    await cdp(dbg, 'Page.enable')
    await cdp(dbg, 'Page.setInterceptFileChooserDialog', { enabled: true })
    state.interceptEnabled = true
  } catch (err) {
    state.interceptEnabled = false
    logger.warn(TAG, 'failed to re-arm interception; scheduling a retry', {
      tabId: state.tabId,
      error: errorMessage(err)
    })
    // A failed re-arm must not leave interception enabled-but-unusable. It is
    // off now (native dialog works); retry shortly and on the next navigation.
    scheduleRearm(state, FAILED_REARM_DELAY_MS)
  }
}

/** Build a File in the page context from in-memory bytes. No disk write at all. */
async function injectBytes(
  state: InjectorState,
  chooser: ChooserParams,
  sessionId: string | undefined,
  image: { buffer: Buffer; mimeType: string },
  context: ListingCoverContext
): Promise<boolean> {
  if (typeof chooser.backendNodeId !== 'number') return false
  const dbg = state.dbg
  const mimeType = normalizeMimeType(image.mimeType)
  const name = coverFileName(context.catalogNumber, mimeType)
  const payload: Record<string, unknown> = {
    base64: image.buffer.toString('base64'),
    name,
    mimeType,
    lastModifiedMs: Date.now()
  }
  try {
    const resolved = await cdp(
      dbg,
      'DOM.resolveNode',
      { backendNodeId: chooser.backendNodeId },
      sessionId
    ) as { object?: { objectId?: string } } | undefined
    const objectId = resolved?.object?.objectId
    if (!objectId) {
      logger.warn(TAG, 'DOM.resolveNode returned no objectId', { tabId: state.tabId })
      return false
    }

    const response = await cdp(
      dbg,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: INJECT_FUNCTION,
        arguments: [{ value: payload }],
        returnByValue: true,
        userGesture: true
      },
      sessionId
    ) as { exceptionDetails?: { text?: string }; result?: { value?: InjectResult } } | undefined

    // The resolveNode handle is no longer needed; releasing it avoids a
    // per-chooser remote-object leak in long publish sessions.
    try {
      await cdp(dbg, 'Runtime.releaseObject', { objectId }, sessionId)
    } catch (err) {
      logger.debug(TAG, 'releaseObject skipped', { tabId: state.tabId, error: errorMessage(err) })
    }

    if (response?.exceptionDetails) {
      logger.warn(TAG, 'page-side File injection threw', {
        tabId: state.tabId,
        reason: response?.exceptionDetails?.text
      })
      return false
    }
    const result = response?.result?.value
    if (!result || result.ok !== true) {
      logger.warn(TAG, 'page-side File injection rejected', {
        tabId: state.tabId,
        reason: result?.reason
      })
      return false
    }
    // mode='selectMultiple' also works: assigning a single-file FileList to a
    // multiple input is valid, and one cover image is all we ever need.
    logger.info(TAG, 'cover injected in page context', {
      tabId: state.tabId,
      mode: chooser.mode ?? 'selectSingle',
      name,
      size: result.size
    })
    return true
  } catch (err) {
    logger.warn(TAG, 'cover injection failed', { tabId: state.tabId, error: errorMessage(err) })
    return false
  }
}

type FallbackResult = 'applied' | 'canceled' | 'failed'

/** Degrade to a real file chosen by the user, then backfill via DOM.setFileInputFiles. */
async function fallbackToFileDialog(
  state: InjectorState,
  chooser: ChooserParams,
  sessionId: string | undefined
): Promise<FallbackResult> {
  let defaultPath: string | undefined
  try {
    defaultPath = app.getPath('pictures')
  } catch (err) {
    logger.warn(TAG, 'could not resolve pictures path', { tabId: state.tabId, error: errorMessage(err) })
  }

  try {
    // Explicit annotation avoids overload/contextual-typing ambiguity for the
    // literal 'openFile' union under strict TypeScript.
    const options: Electron.OpenDialogOptions = {
      defaultPath,
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }]
    }
    const result = await dialog.showOpenDialog(options)
    const filePath = result?.filePaths?.[0]
    if (result?.canceled || !filePath) {
      logger.debug(TAG, 'fallback file dialog canceled', { tabId: state.tabId })
      return 'canceled'
    }
    await cdp(
      state.dbg,
      'DOM.setFileInputFiles',
      { files: [filePath], backendNodeId: chooser.backendNodeId },
      sessionId
    )
    logger.info(TAG, 'fallback file applied via DOM.setFileInputFiles', { tabId: state.tabId })
    return 'applied'
  } catch (err) {
    logger.warn(TAG, 'fallback file dialog / setFileInputFiles failed', {
      tabId: state.tabId,
      error: errorMessage(err)
    })
    return 'failed'
  }
}

async function handleChooser(
  state: InjectorState,
  chooser: ChooserParams,
  sessionId: string | undefined
): Promise<void> {
  if (state.disposed || !isAlive(state.wc)) return
  if (state.handling) {
    // One user click can fire two chooser events (visible button + hidden
    // input). The first image is already uploading: discard the duplicate so
    // it can neither inject a second cover nor consume the auto-cover quota.
    logger.debug(TAG, 'concurrent file chooser discarded', { tabId: state.tabId })
    return
  }
  if (state.autoCoverUsed) {
    // Defensive: interception should already be off. Release this chooser to
    // the native picker without injecting anything.
    void settlePendingChooser(state, false).catch(() => {})
    return
  }
  state.handling = true
  let handled = false
  const runId = `${state.tabId}-${++progressSeq}`
  let finalSent = false
  /**
   * Fire-and-forget progress frames. A throwing renderer-side listener must
   * never break the publish flow, and every run ends in exactly one terminal
   * frame (see the finally block below).
   */
  const progress = (
    phase: ListingCoverProgressPhase,
    percent: number,
    reason?: ListingCoverProgressReason
  ): void => {
    if (phase === 'done' || phase === 'error') finalSent = true
    const frame: ListingCoverProgress = {
      tabId: state.tabId,
      runId,
      phase,
      percent,
      ...(reason ? { reason } : {})
    }
    try {
      state.onProgress?.(frame)
    } catch (err) {
      logger.debug(TAG, 'progress listener threw', { tabId: state.tabId, error: errorMessage(err) })
    }
  }
  try {
    progress('start', 10)
    let context: ListingCoverContext | null = null
    try {
      context = state.getContext(state.tabId)
    } catch (err) {
      logger.warn(TAG, 'cover context provider failed', { tabId: state.tabId, error: errorMessage(err) })
    }
    // The Feishu row is authoritative: a re-archive may have replaced the cover
    // while the renderer still holds an older summary.
    if (context) context = await resolveCoverSourceForChooser(state, context)

    let image: { buffer: Buffer; mimeType: string } | null = null
    // A locally uploaded cover has no public URL: its bytes live in the
    // `coverUrl` attachment cell. Prefer the ATTACHMENT — it is exactly what
    // the latest 入库 wrote — so re-archiving a product never injects the old
    // CDN image. Legacy rows without an attachment still have a usable URL.
    if (context?.attachmentToken) {
      progress('attachment', 50)
      logger.debug(TAG, 'loading Feishu cover attachment', { tabId: state.tabId })
      try {
        const attachment = await loadAttachmentImage(context.attachmentToken)
        if (attachment) image = { buffer: attachment.buffer, mimeType: attachment.mimeType }
      } catch (err) {
        logger.warn(TAG, 'cover attachment load threw', { tabId: state.tabId, error: errorMessage(err) })
      }
      if (!image) {
        logger.warn(TAG, 'cover attachment unavailable, trying cover URL', { tabId: state.tabId })
      }
    }

    if (!image && context?.coverUrl) {
      progress('downloading', 30)
      // Public images only (allowPrivateNetwork=false); host-only logging keeps
      // signed CDN URLs out of the log file.
      logger.debug(TAG, 'fetching cover bytes', {
        tabId: state.tabId,
        host: hostOf(context.coverUrl)
      })
      try {
        image = await fetchImageBuffer(context.coverUrl, false)
      } catch (err) {
        logger.warn(TAG, 'cover fetch threw', { tabId: state.tabId, error: errorMessage(err) })
      }
    }
    if (!image && !context) {
      logger.debug(TAG, 'no cover context, degrading to file dialog', { tabId: state.tabId })
    }

    if (image && context) {
      progress('injecting', 80)
      handled = await injectBytes(state, chooser, sessionId, squareForInjection(image), context)
      if (handled) progress('done', 100)
      else logger.warn(TAG, 'injection failed, degrading to file dialog', { tabId: state.tabId })
    }

    if (!handled) {
      const reason: ListingCoverProgressReason = !image
        ? (context ? 'fetch-failed' : 'no-cover')
        : 'inject-failed'
      progress('error', 100, reason)
      const fallback = await fallbackToFileDialog(state, chooser, sessionId)
      // A deliberate cancel is not a failure: re-arm interception right away
      // instead of surprising the user with a native dialog on the next click.
      handled = fallback !== 'failed'
      if (fallback === 'failed') {
        logger.warn(TAG, 'fallback failed; disabling interception for the native dialog', {
          tabId: state.tabId
        })
      }
    }
  } catch (err) {
    // Never block the publish flow: every failure is caught and logged.
    logger.warn(TAG, 'file chooser handling failed', { tabId: state.tabId, error: errorMessage(err) })
  } finally {
    // A thrown CDP error or an unexpected early return must not leave the
    // renderer waiting on a half-finished progress bar.
    if (!finalSent) progress('error', 100, 'failed')
    // Exactly one file chooser per page/product consumes the automatic cover.
    // Even a degraded manual pick counts as the user's "first image"; every
    // later upload must go through the browser's native picker.
    state.autoCoverUsed = true
    try {
      // Always leave interception OFF (settlePendingChooser cancels the held
      // listener first). Only resetCoverAutoFill() may re-arm it.
      await settlePendingChooser(state, false)
    } catch (err) {
      logger.warn(TAG, 'pending chooser cleanup failed', { tabId: state.tabId, error: errorMessage(err) })
    } finally {
      state.handling = false
      if (state.resetRequested) {
        state.resetRequested = false
        applyAutoCoverReset(state)
      }
    }
  }
}

function fallbackTabId(wc: WebContents): string {
  try {
    return `wc-${String((wc as unknown as { id?: number }).id ?? 'tab')}`
  } catch {
    return 'tab'
  }
}

/**
 * Attach CDP file-chooser interception to one tab. `getContext` is injected by
 * the caller (browser-shell) so this module never imports the IPC layer.
 *
 * `onProgress` is optional and injected by browser-shell; when omitted the
 * injector behaves exactly as before. Stage frames are fire-and-forget, so a
 * slow or broken renderer listener can never delay the CDP work.
 *
 * Accepted forms:
 *   attachCoverInjector(wc, tabId, getContext, onProgress, resolveCoverSource) -- browser-shell
 *   attachCoverInjector(wc, tabId, getContext, onProgress) -- used by tests
 *   attachCoverInjector(wc, tabId, getContext)             -- used by tests
 *   attachCoverInjector(wc, getContext)                    -- example form in the contract
 *
 * A repeated attach only refreshes interception; it never replaces the injected
 * callbacks (production never re-attaches an existing tab).
 *
 * `resolveCoverSource` is optional, bounded by COVER_SOURCE_TIMEOUT_MS and
 * consulted only inside handleChooser; a failure silently keeps the bound
 * context.
 */
export function attachCoverInjector(
  wc: WebContents,
  tabIdOrProvider: string | CoverContextProvider,
  maybeProvider?: CoverContextProvider,
  onProgress?: CoverProgressEmitter,
  resolveCoverSource?: CoverSourceResolver
): void {
  const tabId = typeof tabIdOrProvider === 'string' ? tabIdOrProvider : fallbackTabId(wc)
  const getContext: CoverContextProvider = typeof tabIdOrProvider === 'function'
    ? tabIdOrProvider
    : (maybeProvider ?? (() => null))
  try {
    const existing = injectors.get(wc)
    if (existing) {
      refreshIntercept(wc)
      return
    }
    const dbg = debuggerOf(wc)
    if (!dbg) {
      // sandbox:true views may deny the debugger. Without interception the
      // native file dialog simply keeps working — the ultimate fallback.
      logger.warn(TAG, 'debugger unavailable; cover injection disabled', { tabId })
      return
    }

    const state: InjectorState = {
      wc,
      tabId,
      getContext,
      dbg,
      disposed: false,
      handling: false,
      autoCoverUsed: false,
      resetRequested: false,
      listenersReady: false,
      interceptEnabled: false,
      cancelSupported: true,
      reconnectAttempts: 0,
      onProgress,
      resolveCoverSource,
      onMessage: () => {},
      onDetach: () => {}
    }

    state.onMessage = (...args: unknown[]): void => {
      const method = typeof args[1] === 'string' ? args[1] : ''
      if (method !== 'Page.fileChooserOpened') return
      const params = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as ChooserParams
      // Electron reports the root target's sessionId as `undefined` or an
      // EMPTY STRING. Forwarding either makes Chromium reject the command with
      // "Empty session id is not allowed" (seen on the 闲鱼 publish page).
      const rawSessionId = args[3]
      const sessionId = typeof rawSessionId === 'string' && rawSessionId.length > 0
        ? rawSessionId
        : undefined
      void handleChooser(state, params, sessionId).catch((err: unknown) => {
        logger.warn(TAG, 'unexpected chooser handler error', {
          tabId,
          error: errorMessage(err)
        })
      })
    }
    state.onDetach = (...args: unknown[]): void => {
      if (state.disposed) return
      const reason = typeof args[1] === 'string' ? args[1] : 'unknown'
      state.interceptEnabled = false
      logger.debug(TAG, 'debugger detached; reconnecting', { tabId, reason })
      // Re-attach on demand; listener registration is idempotent via the flag.
      // Bound only this automatic loop so a repeatedly detaching debugger
      // cannot schedule timers forever. A successful enableIntercept resets it.
      if (state.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        logger.warn(TAG, 'giving up automatic reconnect after repeated detaches', { tabId })
        return
      }
      state.reconnectAttempts++
      scheduleRearm(state, RECONNECT_DELAY_MS)
    }

    injectors.set(wc, state)
    injectorsByTab.set(tabId, state)
    void enableIntercept(state).catch((err: unknown) => {
      logger.warn(TAG, 'initial interception setup failed', { tabId, error: errorMessage(err) })
    })
  } catch (err) {
    logger.warn(TAG, 'attachCoverInjector failed', { tabId, error: errorMessage(err) })
  }
}

/**
 * Re-arm the "first image" quota and re-send Page.enable + interception.
 * A fresh page target after navigation needs the CDP agents re-enabled too.
 */
function applyAutoCoverReset(state: InjectorState): void {
  if (state.disposed || !isAlive(state.wc)) return
  state.autoCoverUsed = false
  state.resetRequested = false
  state.reconnectAttempts = 0
  if (state.rearmTimer !== undefined) clearTimeout(state.rearmTimer)
  state.rearmTimer = undefined
  logger.debug(TAG, 'auto cover quota reset', { tabId: state.tabId })
  void enableIntercept(state).catch((err: unknown) => {
    logger.warn(TAG, 'failed to re-enable interception after reset', {
      tabId: state.tabId,
      error: errorMessage(err)
    })
  })
}

/**
 * Reset the automatic-cover quota for one tab / WebContents, or for every
 * attached tab when called without a target. A product switch has no single
 * tab id (the WebContentsView is deliberately left untouched), so resetting
 * all tabs guarantees the next product's cover is the one that gets injected.
 */
export function resetCoverAutoFill(target?: WebContents | string): void {
  try {
    if (target === undefined) {
      for (const state of injectorsByTab.values()) {
        if (state.handling) state.resetRequested = true
        else applyAutoCoverReset(state)
      }
      return
    }
    const state = typeof target === 'string'
      ? injectorsByTab.get(target)
      : injectors.get(target)
    if (!state) return
    if (state.handling) state.resetRequested = true
    else applyAutoCoverReset(state)
  } catch (err) {
    logger.warn(TAG, 'auto cover reset failed', { error: errorMessage(err) })
  }
}

/** Re-send Page.enable + interception after a navigation swaps the page target. */
export function refreshIntercept(wc: WebContents): void {
  try {
    const state = injectors.get(wc)
    // While a chooser is being handled the finally block already re-arms.
    if (!state || state.disposed || state.handling) return
    void enableIntercept(state).catch((err: unknown) => {
      logger.warn(TAG, 'refreshIntercept failed', { tabId: state.tabId, error: errorMessage(err) })
    })
  } catch (err) {
    logger.warn(TAG, 'refreshIntercept threw', { error: errorMessage(err) })
  }
}

/** Detach before `wc.destroy()`; idempotent and never throws. */
export function detachCoverInjector(wc: WebContents): void {
  const state = injectors.get(wc)
  if (!state) return
  injectors.delete(wc)
  injectorsByTab.delete(state.tabId)
  state.disposed = true
  if (state.rearmTimer !== undefined) clearTimeout(state.rearmTimer)
  state.rearmTimer = undefined
  try {
    const dbg = state.dbg
    if (state.listenersReady) {
      dbg.removeListener('message', state.onMessage)
      dbg.removeListener('detach', state.onDetach)
    }
    if (dbg.isAttached()) dbg.detach()
  } catch (err) {
    logger.warn(TAG, 'failed to detach debugger', { tabId: state.tabId, error: errorMessage(err) })
  }
}

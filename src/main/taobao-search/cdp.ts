import type { WebContents } from 'electron'

/**
 * CDP plumbing for the hidden 拍立淘 view. Deliberately mirrors the already
 * proven `listing/cover-injector.ts` patterns (protocol version, per-command
 * timeout, structural DebuggerLike, page-context file construction) so the new
 * Network capture and file injection cannot drift from the working listing path.
 */
export const PROTOCOL_VERSION = '1.3'
export const CDP_TIMEOUT_MS = 20_000

/** Minimal structural view of Electron's `Debugger`; sandbox views may expose less. */
export interface DebuggerLike {
  attach(protocolVersion?: string): void
  detach(): void
  isAttached(): boolean
  sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

export function debuggerOf(wc: WebContents): DebuggerLike | null {
  const raw = (wc as unknown as { debugger?: unknown }).debugger
  return raw && typeof raw === 'object' ? raw as DebuggerLike : null
}

/** Bounded wrapper so a hung renderer can never stall the serial queue. */
export async function cdp(
  dbg: DebuggerLike,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
  timeoutMs = CDP_TIMEOUT_MS
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`CDP ${method} timed out`)), timeoutMs)
    })
    // Electron reports the root target's sessionId as undefined or ''. Passing
    // an empty one makes Chromium reject the command (see cover-injector).
    const command = sessionId
      ? dbg.sendCommand(method, params, sessionId)
      : dbg.sendCommand(method, params)
    return await Promise.race([command, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function ensureAttached(dbg: DebuggerLike): boolean {
  try {
    if (!dbg.isAttached()) dbg.attach(PROTOCOL_VERSION)
    return true
  } catch {
    return false
  }
}

/**
 * Runs in the PAGE context with `this` bound to the `<input type=file>`.
 * Synthetic events have isTrusted=false, which is why the file-chooser
 * interception path (rather than a plain evaluate) is used to obtain the node.
 */
export const INJECT_FILE_FUNCTION = `function (payload) {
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

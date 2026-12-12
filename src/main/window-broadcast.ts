import { BrowserWindow } from 'electron'

/**
 * Send one IPC payload to every live renderer window.
 *
 * Used by all the push channels (query progress, the LAN remote-control
 * channels, and other main-process notifications) so a window that is being torn
 * down is skipped in exactly one place instead of in every emitter.
 */
export function broadcastToWindows(channel: string, payload?: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    const isDestroyed = window.webContents.isDestroyed
    if (typeof isDestroyed === 'function' && isDestroyed.call(window.webContents)) continue
    // Keep the payload-less form a single-argument send: some channels carry
    // no data at all, and listeners/test spies see the arity.
    if (payload === undefined) window.webContents.send(channel)
    else window.webContents.send(channel, payload)
  }
}

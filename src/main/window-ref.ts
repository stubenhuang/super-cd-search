import type { BrowserWindow } from 'electron'

/**
 * The main window is created in main/index.ts, but the listing browser shell
 * needs it from its own IPC module. Keeping the reference in a tiny module
 * avoids a circular import between the two.
 */
let mainWindow: BrowserWindow | null = null

export function setMainWindow(win: BrowserWindow | null): void {
  mainWindow = win
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
}

import { app, BrowserWindow, shell, ipcMain } from 'electron'
import { join } from 'path'
import { registerSettingsIpc } from './ipc/settings'
import { registerOrchestratorIpc } from './ipc/orchestrator'
import { registerImageIpc } from './ipc/image'
import { registerCoverResolutionIpc } from './ipc/cover-resolution'
import { registerCurrencyIpc } from './ipc/currency'
import { registerLoggingIpc } from './ipc/log'
import { registerFeishuIpc } from './ipc/feishu'
import { registerClipboardIpc } from './ipc/clipboard'
import { registerListingIpc } from './ipc/listing'
import { initListingTabsStore } from './listing/tabs-store'
import { disposeListingViews } from './listing/browser-shell'
import { registerTaobaoSearchIpc } from './ipc/taobao-search'
import { disposeTaobaoSession } from './taobao-search/session-view'
import { setMainWindow } from './window-ref'
import { registerUpdaterIpc } from './ipc/updater'
import { initUpdater, disposeUpdater } from './updater'
import { initLogger, getLogLevel, logger, type LogLevel } from './logger'
import { browserPool } from './browser'
import { registerLanIpc } from './ipc/lan'
import { applyLanServer, closeLanServer } from './lan'
import { initCachePersistence, flushCacheToDisk } from './queries/cache'
import { prewarmExchangeRates } from './currency'
import { isAllowedRendererNavigation, isOpenableExternalUrl } from './security/urls'
import { TITLE_BAR_OVERLAY_COLORS, TITLE_BAR_OVERLAY_HEIGHT } from '../shared/theme'
import { LEGACY_SMART_SEARCH_SITES } from '../shared/smart-search'
import { errorMessage } from '../shared/utils'
import { getSetting } from './settings'

const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']

// The app ships a single dark theme, so the overlay colors are fixed.
function titleBarOverlay() {
  return { ...TITLE_BAR_OVERLAY_COLORS, height: TITLE_BAR_OVERLAY_HEIGHT }
}

/** Structure only: external result URLs can carry one-time tokens (x5secdata/spm/_u). */
function externalLinkMeta(raw: unknown): {
  host: string; pathDepth: number; pathLength: number; protocol: string; hasQuery: boolean
} {
  const invalid = { host: 'invalid', pathDepth: 0, pathLength: 0, protocol: 'unknown', hasQuery: false }
  if (typeof raw !== 'string') return invalid
  try {
    const parsed = new URL(raw)
    return {
      host: parsed.hostname,
      pathDepth: parsed.pathname.split('/').filter(Boolean).length,
      pathLength: parsed.pathname.length,
      protocol: parsed.protocol,
      hasQuery: parsed.search.length > 0
    }
  } catch {
    return invalid
  }
}

function createWindow() {
  logger.debug('main', 'creating main window')
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    icon: join(__dirname, '../renderer/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    },
    // Frameless title bar styling per platform.
    // - macOS: hiddenInset keeps the native traffic lights.
    // - Windows: hidden removes the system title bar; the Window Controls
    //   Overlay (titleBarOverlay) is required to draw the native minimize/
    //   maximize/close buttons on top of the page, whose reserved space is
    //   in the renderer header.
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 15, y: 10 }
        }
      : process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: titleBarOverlay()
          }
        : {})
  })

  // Prevent Electron from navigating inside the window
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAllowedRendererNavigation(url, VITE_DEV_SERVER_URL)) return
    event.preventDefault()
    if (isOpenableExternalUrl(url)) void shell.openExternal(url)
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isOpenableExternalUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // The listing browser shell needs the main window to attach its native views.
  setMainWindow(mainWindow)

  if (VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL)
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function cliLogLevel(): string | undefined {
  const withEquals = process.argv.find(arg => arg.startsWith('--log-level='))
  if (withEquals) return withEquals.split('=')[1]
  const index = process.argv.indexOf('--log-level')
  return index >= 0 ? process.argv[index + 1] : undefined
}

app.whenReady().then(async () => {
  const defaultLevel: LogLevel = VITE_DEV_SERVER_URL ? 'debug' : 'info'
  initLogger({
    dir: join(app.getPath('userData'), 'logs'),
    level: cliLogLevel(),
    defaultLevel
  })
  logger.info('main', 'application ready', { logLevel: getLogLevel() })

  initCachePersistence(app.getPath('userData'))
  initListingTabsStore(app.getPath('userData'))
  prewarmExchangeRates()
  // Warm the 智能搜索 browser slots while the UI is loading, so the first
  // catalog lookup starts its HTTP lookups without several Chrome launches
  // competing for the channel deadline. Only warm what the user actually selected.
  // Deterministic HTTP sources never occupy a Chrome slot.
  const smartSites = getSetting('llm')?.sites ?? []
  const legacyPoolKeys = LEGACY_SMART_SEARCH_SITES.filter(key => (smartSites as readonly string[]).includes(key))
  if (legacyPoolKeys.length > 0) browserPool.warmup(legacyPoolKeys)
  registerSettingsIpc()
  registerListingIpc()
  registerTaobaoSearchIpc()
  registerOrchestratorIpc()
  registerLoggingIpc()
  registerImageIpc()
  registerCoverResolutionIpc()
  registerLanIpc()
  registerCurrencyIpc()
  registerUpdaterIpc()
  registerFeishuIpc()
  registerClipboardIpc()

  // Register shell.openExternal handler
  ipcMain.handle('openExternal', async (_event, url: string) => {
    if (!isOpenableExternalUrl(url)) {
      logger.warn('main', 'blocked unsafe external URL', externalLinkMeta(url))
      throw new Error('Only public HTTP and HTTPS links can be opened')
    }
    logger.debug('main', 'openExternal called', externalLinkMeta(url))
    await shell.openExternal(url)
  })

  // The Windows window-controls strip colors follow the app theme; the
  // renderer pushes the fixed dark palette once at startup.
  ipcMain.handle('window:setTitleBarOverlay', (event, options) => {
    if (process.platform !== 'win32') return false
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return false
    const overlay: { color?: string; symbolColor?: string } = {}
    if (typeof options?.color === 'string') overlay.color = options.color
    if (typeof options?.symbolColor === 'string') overlay.symbolColor = options.symbolColor
    win.setTitleBarOverlay(overlay)
    return true
  })

  // Start the LAN server (when enabled) before the window appears so the
  // settings panel can immediately show the QR code / status.
  try {
    await applyLanServer()
  } catch (err) {
    logger.error('lan', 'failed to apply LAN server settings on startup', {
      error: errorMessage(err)
    })
  }

  createWindow()
  // After the window exists so the first state push reaches the renderer.
  initUpdater()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  logger.debug('main', 'all windows closed, tearing down browser/session resources')
  disposeListingViews()
  disposeTaobaoSession()
  setMainWindow(null)
  void browserPool.closeAll().catch(err => logger.warn('main', 'browser pool close failed', { error: errorMessage(err) }))
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  logger.debug('main', 'before-quit: flushing cache and stopping LAN server')
  disposeUpdater()
  flushCacheToDisk()
  void closeLanServer()
})

import { vi } from 'vitest'

// Real Electron returns the same Session for the same partition; tests reach
// this stub via `session.fromPartition('app-proxy', { cache: false })`.
const { sessionStub } = vi.hoisted(() => ({
  sessionStub: {
    setUserAgent: vi.fn(),
    getUserAgent: vi.fn(() => ''),
    setProxy: vi.fn(() => Promise.resolve()),
    closeAllConnections: vi.fn(() => Promise.resolve()),
    fetch: vi.fn(),
    resolveProxy: vi.fn(() => Promise.resolve('DIRECT')),
    clearStorageData: vi.fn(() => Promise.resolve()),
    clearCache: vi.fn(() => Promise.resolve()),
    cookies: {
      get: vi.fn(() => Promise.resolve([])),
      on: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn()
    }
  }
}))

// Electron cannot run under plain Node; provide module-level stubs for the
// pieces imported by main/preload modules so unit tests can run in isolation.
vi.mock('electron', () => {
  const handle = vi.fn()
  return {
    app: {
      getPath: vi.fn(() => '/tmp'),
      getVersion: vi.fn(() => '1.0.0'),
      isPackaged: true,
      whenReady: vi.fn(() => Promise.resolve()),
      on: vi.fn(),
      quit: vi.fn()
    },
    BrowserWindow: class MockBrowserWindow {
        static getAllWindows = vi.fn(() => [])
        static getFocusedWindow = vi.fn(() => null)
        static fromWebContents = vi.fn(() => null)
        webContents = {
          on: vi.fn(),
          removeListener: vi.fn(),
          loadURL: vi.fn(() => Promise.resolve()),
          getURL: vi.fn(() => ''),
          setWindowOpenHandler: vi.fn(),
          isDestroyed: vi.fn(() => false),
          destroy: vi.fn(),
          send: vi.fn()
        }
        focus = vi.fn()
        close = vi.fn()
        destroy = vi.fn()
        isDestroyed = vi.fn(() => false)
        on = vi.fn()
        removeListener = vi.fn()
      },
    ipcMain: { handle, on: vi.fn() },
    dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
    shell: { openExternal: vi.fn() },
    contextBridge: { exposeInMainWorld: vi.fn() },
    ipcRenderer: {
      invoke: vi.fn(),
      send: vi.fn(),
      on: vi.fn()
    },
    nativeImage: {
      // Default is an un-decodable image: `processImage` must keep falling back
      // to the raw buffer (tests/image.test.ts depends on that), and
      // `squareCoverImage` must fall back too. Cover-size tests override
      // `getSize` via mockReturnValue; square-cover tests stub the whole object.
      createFromBuffer: vi.fn(() => {
        // The nativeImage pipeline is chainable (crop -> resize -> toJPEG), so
        // every stage returns the same decodable-shaped stub. Tests can
        // override createFromBuffer with their own fake image as before.
        const image = {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          toBitmap: vi.fn(() => Buffer.alloc(0)),
          toJPEG: vi.fn(() => Buffer.alloc(0)),
          toPNG: vi.fn(() => Buffer.alloc(0)),
          crop: vi.fn(() => image),
          resize: vi.fn(() => image)
        }
        return image
      }),
      createFromBitmap: vi.fn(() => ({
        isEmpty: () => false,
        getSize: () => ({ width: 0, height: 0 }),
        toJPEG: vi.fn(() => Buffer.alloc(0))
      }))
    },
    session: {
      fromPartition: vi.fn(() => sessionStub)
    },
    // Minimal native view so the browser shell can be exercised under Node.
    // Each instance exposes its own webContents mock for assertions.
    WebContentsView: class MockWebContentsView {
      private zoomValue = 1
      webContents = {
        loadURL: vi.fn(() => Promise.resolve()),
        getURL: vi.fn(() => 'https://www.goofish.com/'),
        on: vi.fn(),
        isDestroyed: vi.fn(() => false),
        destroy: vi.fn(),
        setZoomFactor: vi.fn((value: number) => { this.zoomValue = value }),
        getZoomFactor: vi.fn(() => this.zoomValue),
        setWindowOpenHandler: vi.fn(),
        reload: vi.fn(),
        navigationHistory: { goBack: vi.fn(), goForward: vi.fn() },
        debugger: {
          attach: vi.fn(),
          detach: vi.fn(),
          isAttached: vi.fn(() => false),
          sendCommand: vi.fn(async (method: string) =>
            method === 'Network.getResponseBody' ? { body: '{}', base64Encoded: false } : {}),
          on: vi.fn(),
          removeListener: vi.fn()
        }
      }
      setBounds = vi.fn()
    }
  }
})

// electron-store requires a running Electron app; replace it with a tiny
// in-memory store so settings code is testable under Node.
vi.mock('electron-store', () => {
  class MockStore {
    private data: Record<string, unknown>

    constructor(init: { defaults?: Record<string, unknown> } = {}) {
      this.data = { ...(init.defaults || {}) }
    }

    get(key: string) {
      return this.data[key]
    }

    /**
     * electron-store accepts both `set(key, value)` and `set(object)`, and the
     * app relies on the object form (`updateSettings`). Supporting only the
     * two-argument form would silently drop those writes in tests.
     */
    set(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === 'object' && key !== null) {
        Object.assign(this.data, key)
        return
      }
      this.data[key] = value
    }

    delete(key: string) {
      delete this.data[key]
    }

    get store() {
      return this.data
    }
  }

  return { default: MockStore }
})

// getEncryptionKey() short-circuits when this env var is present, avoiding a
// CommonJS-only require('crypto') call inside ESM test execution.
process.env.SETTINGS_ENCRYPTION_KEY = 'a'.repeat(32)

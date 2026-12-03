import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dialog } from 'electron'
import type { WebContents } from 'electron'
import type { ListingCoverContext, ListingCoverProgress } from '../src/shared/listing'

const { mockFetchImageBuffer, mockLoadAttachmentImage } = vi.hoisted(() => ({
  mockFetchImageBuffer: vi.fn(),
  mockLoadAttachmentImage: vi.fn()
}))

vi.mock('../src/main/image', () => ({
  fetchImageBuffer: mockFetchImageBuffer,
  downloadImage: vi.fn()
}))

vi.mock('../src/main/feishu/attachment-image', () => ({
  loadAttachmentImage: mockLoadAttachmentImage
}))

vi.mock('../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import {
  attachCoverInjector,
  detachCoverInjector,
  refreshIntercept,
  resetCoverAutoFill
} from '../src/main/listing/cover-injector'

interface FakeWc {
  wc: WebContents
  dbg: {
    attach: ReturnType<typeof vi.fn>
    detach: ReturnType<typeof vi.fn>
    isAttached: ReturnType<typeof vi.fn>
    sendCommand: ReturnType<typeof vi.fn>
    on: ReturnType<typeof vi.fn>
    removeListener: ReturnType<typeof vi.fn>
  }
  emitMessage: (method: string, params: unknown, sessionId?: string) => void
  listeners: Map<string, (...args: unknown[]) => void>
}

function fakeWebContents(): FakeWc {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const dbg = {
    attach: vi.fn(),
    detach: vi.fn(),
    isAttached: vi.fn(() => true),
    sendCommand: vi.fn(async (method: string) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-1' } }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: { ok: true, name: 'cover.jpg', size: 3 } } }
      }
      return {}
    }),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, fn)
      return dbg
    }),
    removeListener: vi.fn((event: string) => {
      listeners.delete(event)
      return dbg
    })
  }
  const wc = {
    debugger: dbg,
    isDestroyed: () => false,
    id: 7
  } as unknown as WebContents
  return {
    wc,
    dbg,
    listeners,
    emitMessage: (method, params, sessionId) => {
      const listener = listeners.get('message')
      listener?.({}, method, params, sessionId)
    }
  }
}

const context: ListingCoverContext = {
  catalogNumber: 'SICP/6480:1',
  coverUrl: 'https://img.example/cover.jpg',
  tabId: 'tab-1'
}

/** Wait until the async CDP setup / chooser handling has settled. */
async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

/** The CDP wrapper always passes three args, so match by method + params. */
function interceptCalls(dbg: FakeWc['dbg']): Array<{ enabled?: boolean; cancel?: boolean }> {
  return dbg.sendCommand.mock.calls
    .filter(([method]) => method === 'Page.setInterceptFileChooserDialog')
    .map(([, params]) => (params ?? {}) as { enabled?: boolean; cancel?: boolean })
}

function hasMethod(dbg: FakeWc['dbg'], method: string): boolean {
  return dbg.sendCommand.mock.calls.some(([name]) => name === method)
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFetchImageBuffer.mockResolvedValue({
    buffer: Buffer.from('img'),
    mimeType: 'image/jpeg'
  })
  mockLoadAttachmentImage.mockResolvedValue(null)
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({
    canceled: false,
    filePaths: ['/tmp/manual.jpg']
  } as Electron.OpenDialogReturnValue)
})

describe('zero-disk cover injection', () => {
  it('injects original bytes into input.files without writing any file', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()

    expect(interceptCalls(dbg).some(call => call.enabled === true)).toBe(true)
    emitMessage('Page.fileChooserOpened', { frameId: 'f-1', mode: 'selectSingle', backendNodeId: 42 })
    await flush()

    expect(mockFetchImageBuffer).toHaveBeenCalledWith(context.coverUrl, false)
    const call = dbg.sendCommand.mock.calls.find(([method]) => method === 'Runtime.callFunctionOn')
    expect(call).toBeDefined()
    const params = call?.[1] as {
      objectId: string
      functionDeclaration: string
      arguments: Array<{ value: Record<string, unknown> }>
    }
    expect(params.objectId).toBe('node-1')
    expect(params.functionDeclaration).toContain('input.files = dt.files')
    expect(params.functionDeclaration).toContain("new Event('change'")
    const payload = params.arguments[0].value
    expect(payload.base64).toBe(Buffer.from('img').toString('base64'))
    // Illegal filename characters from the catalog number are sanitized.
    expect(payload.name).toBe('SICP-6480-1.jpg')
    expect(payload.mimeType).toBe('image/jpeg')
    expect(typeof payload.lastModifiedMs).toBe('number')

    // The defining property: no file path is ever handed to the browser.
    expect(hasMethod(dbg, 'DOM.setFileInputFiles')).toBe(false)
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()

    // The held chooser listener is released and interception stays OFF, so
    // the user's second upload uses the browser's own picker. Poll because
    // this happens after several more awaited CDP round-trips.
    await vi.waitFor(() => {
      expect(interceptCalls(dbg).some(call => call.enabled === false)).toBe(true)
    }, { timeout: 2000 })
    detachCoverInjector(wc)
  })

  it('injects a locally uploaded Feishu attachment when no URL exists', async () => {
    mockLoadAttachmentImage.mockResolvedValue({
      buffer: Buffer.from('local-cover'),
      mimeType: 'image/png'
    })
    const attachmentContext: ListingCoverContext = {
      catalogNumber: 'NF-1',
      coverUrl: null,
      attachmentToken: 'tok_1',
      tabId: 'tab-1'
    }
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => attachmentContext)
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 48 })
    await flush()

    expect(mockFetchImageBuffer).not.toHaveBeenCalled()
    expect(mockLoadAttachmentImage).toHaveBeenCalledWith('tok_1')
    const call = dbg.sendCommand.mock.calls.find(([method]) => method === 'Runtime.callFunctionOn')
    const params = call?.[1] as { arguments: Array<{ value: Record<string, unknown> }> }
    expect(params.arguments[0].value.base64).toBe(Buffer.from('local-cover').toString('base64'))
    expect(params.arguments[0].value.mimeType).toBe('image/png')
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    detachCoverInjector(wc)
  })

  it('degrades to a user-picked file when no cover context is bound', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => null)
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 43 })
    await flush()

    expect(mockFetchImageBuffer).not.toHaveBeenCalled()
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
    expect(dbg.sendCommand).toHaveBeenCalledWith(
      'DOM.setFileInputFiles',
      { files: ['/tmp/manual.jpg'], backendNodeId: 43 }
    )
    detachCoverInjector(wc)
  })

  it('degrades to the dialog when the original bytes cannot be fetched', async () => {
    mockFetchImageBuffer.mockResolvedValue(null)
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectMultiple', backendNodeId: 44 })
    await flush()

    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
    expect(dbg.sendCommand).toHaveBeenCalledWith(
      'DOM.setFileInputFiles',
      expect.objectContaining({ files: ['/tmp/manual.jpg'] })
    )
    detachCoverInjector(wc)
  })

  it('ignores unrelated debugger messages and detaches cleanly', async () => {
    const { wc, dbg, emitMessage, listeners } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()

    emitMessage('Page.loadEventFired', {})
    await flush()
    expect(dbg.sendCommand).not.toHaveBeenCalledWith('Runtime.callFunctionOn', expect.anything())

    refreshIntercept(wc)
    await flush()
    expect(dbg.attach).not.toHaveBeenCalled() // already attached

    detachCoverInjector(wc)
    expect(dbg.removeListener).toHaveBeenCalledWith('message', expect.any(Function))
    expect(dbg.removeListener).toHaveBeenCalledWith('detach', expect.any(Function))
    expect(dbg.detach).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
  })

  it('never passes an empty session id to Electron debugger.sendCommand', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()
    // Electron passes '' for the root target's sessionId on real pages.
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 45 }, '')
    await flush()
    // Regression: forwarding '' (or undefined) as the third argument makes
    // Chromium reject the command with "Empty session id is not allowed",
    // which silently broke injection on the real 闲鱼 publish page even
    // though interception itself worked fine.
    const oversized = dbg.sendCommand.mock.calls.filter(call => call.length > 2)
    expect(oversized).toEqual([])
    detachCoverInjector(wc)
  })

  it('discards a duplicate chooser that arrives while another is in flight', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()
    // One user click can fire two chooser events (visible button + hidden
    // input). Only the first image may be auto-filled.
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 46 })
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 47 })
    await vi.waitFor(() => {
      expect(hasMethod(dbg, 'Runtime.callFunctionOn')).toBe(true)
    }, { timeout: 2000 })
    await flush()
    const resolved = dbg.sendCommand.mock.calls.filter(([method]) => method === 'DOM.resolveNode')
    expect(resolved).toHaveLength(1)
    expect(resolved[0][1]).toEqual({ backendNodeId: 46 })
    detachCoverInjector(wc)
  })

  it('only intercepts the first upload and leaves the native picker usable', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 70 })
    await vi.waitFor(() => {
      expect(interceptCalls(dbg).some(call => call.enabled === false)).toBe(true)
    }, { timeout: 2000 })
    await flush()

    // No re-arm after the first chooser: every later image goes native.
    const calls = interceptCalls(dbg)
    expect(calls.at(-1)).toEqual({ enabled: false })
    expect(calls.filter(call => call.enabled === true && !call.cancel)).toHaveLength(1)

    const before = dbg.sendCommand.mock.calls.filter(([m]) => m === 'Runtime.callFunctionOn').length
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 71 })
    await flush()
    const after = dbg.sendCommand.mock.calls.filter(([m]) => m === 'Runtime.callFunctionOn').length
    expect(after).toBe(before)
    detachCoverInjector(wc)
  })

  it('re-arms the quota when the page or product is reset', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context)
    await flush()
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 72 })
    await vi.waitFor(() => {
      expect(interceptCalls(dbg).some(call => call.enabled === false)).toBe(true)
    }, { timeout: 2000 })
    await flush()

    resetCoverAutoFill('tab-1')
    await vi.waitFor(() => {
      expect(interceptCalls(dbg).at(-1)).toEqual({ enabled: true })
    }, { timeout: 2000 })

    const before = dbg.sendCommand.mock.calls.filter(([m]) => m === 'Runtime.callFunctionOn').length
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 73 })
    await vi.waitFor(() => {
      const after = dbg.sendCommand.mock.calls.filter(([m]) => m === 'Runtime.callFunctionOn').length
      expect(after).toBe(before + 1)
    }, { timeout: 2000 })
    detachCoverInjector(wc)
  })

  it('prefers the Feishu attachment over a stale coverUrl', async () => {
    mockLoadAttachmentImage.mockResolvedValue({
      buffer: Buffer.from('fresh-cover'),
      mimeType: 'image/webp'
    })
    const both: ListingCoverContext = { ...context, attachmentToken: 'tok_fresh' }
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => both)
    await flush()
    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 74 })
    await flush()

    expect(mockLoadAttachmentImage).toHaveBeenCalledWith('tok_fresh')
    expect(mockFetchImageBuffer).not.toHaveBeenCalled()
    const call = dbg.sendCommand.mock.calls.find(([m]) => m === 'Runtime.callFunctionOn')
    const params = call?.[1] as { arguments: Array<{ value: Record<string, unknown> }> }
    expect(params.arguments[0].value.base64).toBe(Buffer.from('fresh-cover').toString('base64'))
    detachCoverInjector(wc)
  })

  it('emits staged progress frames for a successful cover injection', async () => {
    const { wc, emitMessage } = fakeWebContents()
    const frames: ListingCoverProgress[] = []
    attachCoverInjector(wc, 'tab-1', () => context, frame => frames.push(frame))
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 61 })
    await vi.waitFor(() => {
      expect(frames.some(frame => frame.phase === 'done')).toBe(true)
    }, { timeout: 2000 })

    expect(frames.map(frame => frame.phase)).toEqual(['start', 'downloading', 'injecting', 'done'])
    expect(frames.map(frame => frame.percent)).toEqual([10, 30, 80, 100])
    expect(frames.every(frame => frame.tabId === 'tab-1')).toBe(true)
    // One chooser == one run, so a stale frame can never repaint an older run.
    expect(new Set(frames.map(frame => frame.runId)).size).toBe(1)
    detachCoverInjector(wc)
  })

  it('reports the attachment stage for a locally uploaded cover', async () => {
    mockLoadAttachmentImage.mockResolvedValue({
      buffer: Buffer.from('local'),
      mimeType: 'image/png'
    })
    const { wc, emitMessage } = fakeWebContents()
    const frames: ListingCoverProgress[] = []
    const attachmentContext: ListingCoverContext = {
      catalogNumber: 'NF-2', coverUrl: null, attachmentToken: 'tok_2', tabId: 'tab-1'
    }
    attachCoverInjector(wc, 'tab-1', () => attachmentContext, frame => frames.push(frame))
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 62 })
    await vi.waitFor(() => {
      expect(frames.some(frame => frame.phase === 'done')).toBe(true)
    }, { timeout: 2000 })

    expect(frames.map(frame => frame.phase)).toEqual(['start', 'attachment', 'injecting', 'done'])
    expect(frames.map(frame => frame.percent)).toEqual([10, 50, 80, 100])
    detachCoverInjector(wc)
  })

  it('ends in one error frame when no cover is bound and the dialog fallback is used', async () => {
    const { wc, emitMessage } = fakeWebContents()
    const frames: ListingCoverProgress[] = []
    attachCoverInjector(wc, 'tab-1', () => null, frame => frames.push(frame))
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 63 })
    await vi.waitFor(() => {
      expect(frames.some(frame => frame.phase === 'error')).toBe(true)
    }, { timeout: 2000 })

    expect(frames.at(-1)?.reason).toBe('no-cover')
    expect(frames.at(-1)?.percent).toBe(100)
    expect(frames.filter(frame => frame.phase === 'error')).toHaveLength(1)
    detachCoverInjector(wc)
  })

  it('keeps injecting when the progress listener throws', async () => {
    const { wc, dbg, emitMessage } = fakeWebContents()
    attachCoverInjector(wc, 'tab-1', () => context, () => {
      throw new Error('renderer listener failed')
    })
    await flush()

    emitMessage('Page.fileChooserOpened', { mode: 'selectSingle', backendNodeId: 64 })
    await vi.waitFor(() => {
      expect(hasMethod(dbg, 'Runtime.callFunctionOn')).toBe(true)
    }, { timeout: 2000 })
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    detachCoverInjector(wc)
  })
})

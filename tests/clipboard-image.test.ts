import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ipcMain } from 'electron'
import { registeredHandler } from './helpers/ipc'
import { LOCAL_IMAGE_MAX_BYTES } from '../src/shared/image'
import {
  readClipboardPng,
  registerClipboardIpc,
  type ClipboardImageReader,
  type ClipboardImageSource
} from '../src/main/ipc/clipboard'

vi.mock('../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

function source(image: Partial<ClipboardImageReader> | null, throws = false): ClipboardImageSource {
  return {
    readImage: () => {
      if (throws) throw new Error('clipboard unavailable')
      return {
        isEmpty: () => image?.isEmpty?.() ?? image === null,
        toPNG: () => image?.toPNG?.() ?? Buffer.alloc(0)
      }
    }
  }
}

const png = Buffer.from('89504e470d0a1a0a', 'hex')

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear()
})

describe('readClipboardPng', () => {
  it('returns PNG bytes as base64 with a fixed mime type', () => {
    expect(readClipboardPng(source({ isEmpty: () => false, toPNG: () => png }))).toEqual({
      available: true,
      base64: png.toString('base64'),
      mimeType: 'image/png'
    })
  })

  it('reports an empty clipboard for missing/empty images', () => {
    expect(readClipboardPng(null)).toEqual({ available: false, reason: 'empty' })
    expect(readClipboardPng(undefined)).toEqual({ available: false, reason: 'empty' })
    expect(readClipboardPng(source({ isEmpty: () => true }))).toEqual({ available: false, reason: 'empty' })
    expect(readClipboardPng(source({ isEmpty: () => false, toPNG: () => Buffer.alloc(0) })))
      .toEqual({ available: false, reason: 'empty' })
  })

  it('enforces the same 8 MB cap before bytes cross IPC', () => {
    expect(readClipboardPng(source({
      isEmpty: () => false,
      toPNG: () => Buffer.alloc(LOCAL_IMAGE_MAX_BYTES + 1)
    }))).toEqual({ available: false, reason: 'tooLarge' })
  })

  it('degrades to an error result when the OS clipboard throws', () => {
    expect(readClipboardPng(source(null, true))).toEqual({ available: false, reason: 'error' })
  })
})

describe('registerClipboardIpc', () => {
  it('registers a read-only handler on the clipboard channel', () => {
    registerClipboardIpc(source({ isEmpty: () => false, toPNG: () => png }))
    const handler = registeredHandler(ipcMain, 'clipboard:read-image')
    expect(handler).toBeTypeOf('function')
    expect(handler?.()).toEqual({
      available: true,
      base64: png.toString('base64'),
      mimeType: 'image/png'
    })
  })

  it('never lets a failing clipboard leak an exception to the renderer', () => {
    registerClipboardIpc(source(null, true))
    const handler = registeredHandler(ipcMain, 'clipboard:read-image')
    expect(handler?.()).toEqual({ available: false, reason: 'error' })
  })
})

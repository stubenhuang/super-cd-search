import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BrowserWindow } from 'electron'
import { MAX_LAN_SEARCH_INPUT_CHARS } from '../src/shared/search'

const { mockIsBatchQueryRunning } = vi.hoisted(() => ({
  mockIsBatchQueryRunning: vi.fn(() => false)
}))

vi.mock('../src/main/orchestrator', () => ({
  isBatchQueryRunning: mockIsBatchQueryRunning
}))

import {
  applyLanServer,
  closeLanServer,
  getLanSearchState,
  handleLanFlowAction,
  handleLanSearchInput,
  handleLanSearchRun,
  setLanSearchAvailability,
  setLanSearchCatalogCount,
  setLanSearchState
} from '../src/main/lan'
import { closeLanAfterTest, getFreePort, maxCatalogInput, mockDesktopWindow, mockSearchState, resetLanSettings } from './helpers/lan'
import { setSetting } from '../src/main/settings'

beforeEach(async () => {
  vi.clearAllMocks()
  mockIsBatchQueryRunning.mockReturnValue(false)
  await resetLanSettings()
  setSetting('lanEnabled', true)
  setSetting('lanHost', '127.0.0.1')
  // A free port avoids EADDRINUSE races with other LAN test files that bind
  // the default port in parallel workers.
  setSetting('lanPort', await getFreePort())
})

afterEach(async () => {
  await closeLanAfterTest()
  vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([])
})

describe('setLanSearchState / getLanSearchState', () => {
  it('round-trips the snapshot pushed by the renderer', () => {
    setLanSearchState(mockSearchState({ phase: 'searching', input: 'TOCP-1', total: 1 }))
    expect(getLanSearchState()).toMatchObject({
      phase: 'searching',
      input: 'TOCP-1',
      total: 1
    })
  })
})

describe('handleLanSearchInput', () => {
  it('rejects edits while the desktop search controls are unavailable', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])

    expect(handleLanSearchInput('TOCP-1')).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('搜索')
    })
  })

  it('rejects text that is too long', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)

    expect(handleLanSearchInput('x'.repeat(MAX_LAN_SEARCH_INPUT_CHARS + 1))).toMatchObject({ status: 'error' })
  })

  it('accepts text exactly at the character cap', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)

    expect(handleLanSearchInput('x'.repeat(MAX_LAN_SEARCH_INPUT_CHARS))).toEqual({ status: 'ok' })
  })

  it('accepts a full 50-catalog input from the phone', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)

    const text = maxCatalogInput()
    expect(handleLanSearchInput(text)).toEqual({ status: 'ok' })
    expect(send).toHaveBeenCalledWith('lan:input-changed', text)
  })

  it('forwards the phone text to every desktop window', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)

    expect(handleLanSearchInput('TOCP-1, VICP-2')).toEqual({ status: 'ok' })
    expect(send).toHaveBeenCalledWith('lan:input-changed', 'TOCP-1, VICP-2')
  })

  it('rejects edits when no desktop window is open', async () => {
    await applyLanServer()
    setLanSearchAvailability(true)

    expect(handleLanSearchInput('TOCP-1')).toMatchObject({ status: 'unavailable' })
  })
})

describe('handleLanSearchRun', () => {
  it('rejects when the desktop search box is empty', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)

    expect(await handleLanSearchRun()).toMatchObject({
      status: 'error',
      message: expect.stringContaining('搜索框为空')
    })
  })

  it('rejects while the desktop is busy', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchCatalogCount(1)

    expect(await handleLanSearchRun()).toMatchObject({ status: 'unavailable' })
  })

  it('triggers the desktop search pipeline', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)
    setLanSearchCatalogCount(1)

    expect(await handleLanSearchRun()).toEqual({ status: 'ok' })
    expect(send).toHaveBeenCalledWith('lan:search-requested')
  })

  it('waits briefly for an in-flight phone edit before rejecting an empty box', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)

    const pending = handleLanSearchRun()
    // The catalog count arrives while the grace period is running.
    setTimeout(() => setLanSearchCatalogCount(1), 50)
    expect(await pending).toEqual({ status: 'ok' })
    expect(send).toHaveBeenCalledWith('lan:search-requested')
  })
})

describe('handleLanFlowAction', () => {
  it('rejects while the desktop is busy', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])

    expect(handleLanFlowAction()).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('搜索')
    })
  })

  it('broadcasts the close channel to every desktop window', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)

    expect(handleLanFlowAction()).toEqual({ status: 'ok' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('lan:flow-close')
  })
})

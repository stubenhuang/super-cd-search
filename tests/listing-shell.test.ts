import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ipcMain, type BrowserWindow } from 'electron'
import { registeredHandler } from './helpers/ipc'
import { deleteSetting } from '../src/main/settings'
import {
  closeListingBrowser,
  disposeListingViews,
  getListingAccounts,
  getListingBrowserState,
  navigateListing,
  openListingBrowser,
  setListingAccounts,
  setListingBounds,
  setListingOverlayOpen,
  setListingOverlayReason,
  listingZoomFactor,
  LISTING_DESIGN_WIDTH
} from '../src/main/listing/browser-shell'
import { readListingTabs, writeListingTabs } from '../src/main/listing/tabs-store'
import { getMainWindow, setMainWindow } from '../src/main/window-ref'
import { registerListingIpc } from '../src/main/ipc/listing'
import type { ListingBrowserState } from '../src/shared/listing'

const { mockLoadThumbnail, mockLoadAttachmentImage, mockReadListingDetail } = vi.hoisted(() => ({
  mockLoadThumbnail: vi.fn(),
  mockLoadAttachmentImage: vi.fn(),
  mockReadListingDetail: vi.fn()
}))
vi.mock('../src/main/feishu/archive-detail', () => ({ readListingDetail: mockReadListingDetail }))
vi.mock('../src/main/feishu/attachment-thumbnail', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/feishu/attachment-thumbnail')>(),
  loadAttachmentThumbnail: mockLoadThumbnail
}))
vi.mock('../src/main/feishu/attachment-image', () => ({ loadAttachmentImage: mockLoadAttachmentImage }))

const ACCOUNTS = [
  { id: 'TB Shop', platform: 'taobao', label: '淘宝主店', publishUrl: 'https://seller.taobao.com/' },
  { id: 'XY Shop', platform: 'xianyu', label: '闲鱼号', publishUrl: 'https://www.goofish.com/' }
]

beforeEach(() => {
  vi.clearAllMocks()
  deleteSetting('listingAccounts')
})

describe('listing browser shell (no window attached)', () => {
  it('keeps a null main window reference when unset', () => {
    setMainWindow(null)
    expect(getMainWindow()).toBeNull()
  })

  it('reads an empty tab state before persistence is initialized', () => {
    expect(readListingTabs()).toEqual({ version: 1, accounts: {} })
    expect(() => writeListingTabs({ version: 1, accounts: {} })).not.toThrow()
  })

  it('normalizes accounts on the way in and out', () => {
    expect(getListingAccounts()).toEqual([])
    const saved = setListingAccounts(ACCOUNTS)
    expect(saved.map(account => account.id)).toEqual(['tb-shop', 'xy-shop'])
    expect(getListingAccounts()).toEqual(saved)
  })

  it('returns a closed browser state and tolerates inert commands', () => {
    expect(getListingBrowserState().open).toBe(false)
    expect(navigateListing('back').open).toBe(false)
    expect(navigateListing('go', 'https://evil.com/').open).toBe(false)
    expect(() => setListingBounds({ x: 0, y: 0, width: 100, height: 100 })).not.toThrow()
    expect(() => setListingBounds({ x: Number.NaN, y: 0, width: 1, height: 1 })).not.toThrow()
    expect(closeListingBrowser().open).toBe(false)
    expect(() => disposeListingViews()).not.toThrow()
  })

  it('refuses to open a browser for an unknown account', () => {
    const state = openListingBrowser('missing-account')
    expect(state.open).toBe(false)
    expect(state.error).toContain('账号不存在')
  })
})

describe('listing IPC', () => {
  function handler(channel: string): (...args: unknown[]) => unknown {
    registerListingIpc()
    const found = registeredHandler(vi.mocked(ipcMain), channel)
    if (!found) throw new Error(`missing handler ${channel}`)
    return found
  }

  it('validates account payloads before storing them', async () => {
    const saved = await handler('listing:set-accounts')(null, ACCOUNTS) as Array<{ id: string }>
    expect(saved.map(account => account.id)).toEqual(['tb-shop', 'xy-shop'])
    expect(await handler('listing:accounts')(null)).toEqual(saved)
  })

  it('rejects non-marketplace URLs but accepts platform hosts', () => {
    expect(handler('listing:is-allowed-url')(null, 'https://seller.taobao.com/')).toBe(true)
    expect(handler('listing:is-allowed-url')(null, 'https://www.goofish.com/publish')).toBe(true)
    expect(handler('listing:is-allowed-url')(null, 'https://evil.com/')).toBe(false)
    expect(handler('listing:is-allowed-url')(null, 'file:///etc/passwd')).toBe(false)
  })

  it('ignores unknown navigation actions and accepts bounds', () => {
    const state = handler('listing:navigate')(null, 'jump', 'https://seller.taobao.com/') as ListingBrowserState
    expect(state.open).toBe(false)
    expect(handler('listing:bounds')(null, { x: 1, y: 2, width: 3, height: 4 })).toBe(true)
  })

  it('returns an unconfigured archive status without credentials', async () => {
    const result = await handler('listing:archive')(null) as { status: string }
    expect(result.status).toBe('unconfigured')
  })

  it('accepts the force flag and never caches a transient status', async () => {
    const archive = handler('listing:archive')
    expect(await archive(null, { force: true })).toMatchObject({ status: 'unconfigured' })
    expect(await archive(null, { force: 'true' })).toMatchObject({ status: 'unconfigured' })
    expect(await archive(null)).toMatchObject({ status: 'unconfigured' })
  })

  it('normalizes thumbnail size and keeps the legacy original-byte path', async () => {
    expect(await handler('listing:cover-attachment')(null, '../evil', 64)).toBeNull()
    expect(mockLoadThumbnail).not.toHaveBeenCalled()
    mockLoadThumbnail.mockResolvedValue({ base64: 'AAA', mimeType: 'image/jpeg' })
    expect(await handler('listing:cover-attachment')(null, 'tok_1', 1))
      .toEqual({ base64: 'AAA', mimeType: 'image/jpeg' })
    expect(mockLoadThumbnail).toHaveBeenCalledWith('tok_1', 32)
    mockLoadAttachmentImage.mockResolvedValue({ buffer: Buffer.from([1]), mimeType: 'image/png' })
    expect(await handler('listing:cover-attachment')(null, 'tok_1'))
      .toEqual({ base64: 'AQ==', mimeType: 'image/png' })
  })

  it('validates the on-demand detail payload', async () => {
    const detail = handler('listing:archive-detail')
    expect(await detail(null, null)).toMatchObject({ status: 'error' })
    expect(await detail(null, [])).toMatchObject({ status: 'error' })
    mockReadListingDetail.mockResolvedValue({ status: 'ok', item: null })
    expect(await detail(null, { catalogNumber: 'A-1', force: true })).toMatchObject({ status: 'ok' })
    expect(mockReadListingDetail).toHaveBeenCalledWith('A-1', { force: true })
  })

  it('only accepts real booleans on the overlay channel', () => {
    const overlay = handler('listing:overlay')
    expect(overlay(null, true)).toBe(true)
    expect(overlay(null, 'true')).toBe(false)
    expect(overlay(null, null)).toBe(false)
    expect(overlay(null, false)).toBe(false)
  })
})

describe('listing view adaptive zoom', () => {
  it('scales a desktop-width page to the slot, never above 100% or below 50%', () => {
    expect(listingZoomFactor(LISTING_DESIGN_WIDTH)).toBe(1)
    expect(listingZoomFactor(700)).toBe(0.55)
    expect(listingZoomFactor(300)).toBe(0.5)
    expect(listingZoomFactor(2000)).toBe(1)
    expect(listingZoomFactor(0)).toBe(1)
    expect(listingZoomFactor(Number.NaN)).toBe(1)
  })

  it('applies the zoom to the attached view when bounds arrive, and follows resize', () => {
    const win = {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      on: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false)
    }
    disposeListingViews()
    setMainWindow(win as unknown as BrowserWindow)
    setListingAccounts(ACCOUNTS)

    expect(openListingBrowser('xy-shop').open).toBe(true)
    const added = win.contentView.addChildView.mock.calls.at(-1)?.[0] as {
      webContents: { setZoomFactor: ReturnType<typeof vi.fn> }
    }
    expect(added).toBeDefined()

    setListingBounds({ x: 400, y: 100, width: 700, height: 600 })
    expect(added.webContents.setZoomFactor).toHaveBeenLastCalledWith(0.55)

    // A wider slot must grow back to 100% instead of staying shrunk.
    setListingBounds({ x: 300, y: 100, width: 1400, height: 600 })
    expect(added.webContents.setZoomFactor).toHaveBeenLastCalledWith(1)

    disposeListingViews()
    setMainWindow(null)
  })
})

describe('listing overlay visibility', () => {
  it('shrinks the attached view while an overlay is open and restores the exact rect', () => {
    const win = {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      on: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false)
    }
    disposeListingViews()
    setMainWindow(win as unknown as BrowserWindow)
    setListingAccounts(ACCOUNTS)
    expect(openListingBrowser('xy-shop').open).toBe(true)
    const added = win.contentView.addChildView.mock.calls.at(-1)?.[0] as {
      setBounds: ReturnType<typeof vi.fn>
      webContents: { setZoomFactor: ReturnType<typeof vi.fn> }
    }
    expect(added).toBeDefined()

    const bounds = { x: 400, y: 100, width: 700, height: 600 }
    setListingBounds(bounds)
    expect(added.setBounds).toHaveBeenLastCalledWith(bounds)
    expect(added.webContents.setZoomFactor).toHaveBeenLastCalledWith(0.55)
    const zoomCalls = added.webContents.setZoomFactor.mock.calls.length

    expect(setListingOverlayOpen(true)).toBe(true)
    expect(added.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1, height: 1 })
    // A 1px slot must never shrink the page to the 50% zoom floor.
    expect(added.webContents.setZoomFactor.mock.calls.length).toBe(zoomCalls)
    // Opening twice is idempotent; the renderer may re-announce the state.
    expect(setListingOverlayOpen(true)).toBe(true)
    expect(added.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1, height: 1 })

    expect(setListingOverlayOpen(false)).toBe(false)
    expect(added.setBounds).toHaveBeenLastCalledWith(bounds)

    disposeListingViews()
    setMainWindow(null)
  })

  it('keeps multiple overlay owners independent until the last one closes', () => {
    const win = {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      on: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false)
    }
    disposeListingViews()
    setMainWindow(win as unknown as BrowserWindow)
    setListingAccounts(ACCOUNTS)
    expect(openListingBrowser('xy-shop').open).toBe(true)
    const added = win.contentView.addChildView.mock.calls.at(-1)?.[0] as {
      setBounds: ReturnType<typeof vi.fn>
      webContents: { setZoomFactor: ReturnType<typeof vi.fn> }
    }
    expect(added).toBeDefined()

    const bounds = { x: 400, y: 100, width: 700, height: 600 }
    setListingBounds(bounds)
    expect(added.setBounds).toHaveBeenLastCalledWith(bounds)
    const visibleCalls = added.setBounds.mock.calls.length

    expect(setListingOverlayReason('accounts', true)).toBe(true)
    expect(setListingOverlayReason('taobao-risk', true)).toBe(true)
    expect(added.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1, height: 1 })
    // Opening the same owner twice must not release the other owner.
    expect(setListingOverlayReason('accounts', true)).toBe(true)
    expect(setListingOverlayOpen(false)).toBe(true)
    expect(added.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1, height: 1 })
    expect(added.setBounds.mock.calls.slice(visibleCalls).every(([rect]) => rect.width === 1 && rect.height === 1)).toBe(true)
    const zoomCalls = added.webContents.setZoomFactor.mock.calls.length
    expect(setListingOverlayReason('taobao-risk', false)).toBe(false)
    expect(added.setBounds).toHaveBeenLastCalledWith(bounds)
    // Restoring the slot re-applies scale-to-fit without churning while hidden.
    expect(added.webContents.setZoomFactor).toHaveBeenLastCalledWith(0.55)
    expect(added.webContents.setZoomFactor.mock.calls.length).toBe(zoomCalls)

    disposeListingViews()
    setMainWindow(null)
  })

  it('clears every overlay owner when all views are disposed', () => {
    const win = {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      on: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false)
    }
    disposeListingViews()
    setMainWindow(win as unknown as BrowserWindow)
    setListingAccounts(ACCOUNTS)
    expect(openListingBrowser('xy-shop').open).toBe(true)
    expect(setListingOverlayReason('accounts', true)).toBe(true)
    expect(setListingOverlayReason('taobao-risk', true)).toBe(true)

    disposeListingViews()
    setMainWindow(win as unknown as BrowserWindow)
    expect(openListingBrowser('xy-shop').open).toBe(true)
    const added = win.contentView.addChildView.mock.calls.at(-1)?.[0] as {
      setBounds: ReturnType<typeof vi.fn>
    }
    setListingBounds({ x: 10, y: 20, width: 640, height: 480 })
    expect(added.setBounds).toHaveBeenLastCalledWith({ x: 10, y: 20, width: 640, height: 480 })
    disposeListingViews()
    setMainWindow(null)
  })

  it('clears a pending overlay when all views are disposed', () => {
    expect(setListingOverlayOpen(true)).toBe(true)
    disposeListingViews()
    // Re-attaching after disposal must not inherit a hidden-view flag.
    const win = {
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      on: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false)
    }
    setMainWindow(win as unknown as BrowserWindow)
    setListingAccounts(ACCOUNTS)
    expect(openListingBrowser('xy-shop').open).toBe(true)
    const added = win.contentView.addChildView.mock.calls.at(-1)?.[0] as {
      setBounds: ReturnType<typeof vi.fn>
    }
    setListingBounds({ x: 10, y: 20, width: 640, height: 480 })
    expect(added.setBounds).toHaveBeenLastCalledWith({ x: 10, y: 20, width: 640, height: 480 })
    disposeListingViews()
    setMainWindow(null)
  })
})

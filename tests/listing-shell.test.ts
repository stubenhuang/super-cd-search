import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ipcMain } from 'electron'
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
  setListingBounds
} from '../src/main/listing/browser-shell'
import { readListingTabs, writeListingTabs } from '../src/main/listing/tabs-store'
import { getMainWindow, setMainWindow } from '../src/main/window-ref'
import { registerListingIpc } from '../src/main/ipc/listing'
import type { ListingBrowserState } from '../src/shared/listing'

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
})

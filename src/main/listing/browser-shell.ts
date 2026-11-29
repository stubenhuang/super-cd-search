import { session, WebContentsView, type WebContents } from 'electron'
import {
  accountPartition,
  DEFAULT_PUBLISH_URL,
  isAllowedListingUrl,
  LISTING_CHROME_UA,
  MAX_LISTING_TABS_PER_ACCOUNT,
  mergeAccountTabs,
  normalizeListingAccounts,
  type ListingBrowserState,
  type ListingTabSnapshot,
  type ListingTabView,
  type ListingTabsState,
  type ListingViewBounds
} from '../../shared/listing'
import type { ListingAccount } from '../../shared/types'
import { errorMessage } from '../../shared/utils'
import { broadcastToWindows } from '../window-broadcast'
import { getSetting, setSetting } from '../settings'
import { getMainWindow } from '../window-ref'
import { logger } from '../logger'
import { readListingTabs, writeListingTabs } from './tabs-store'

interface TabEntry {
  tabId: string
  accountId: string
  view: WebContentsView
  wc: WebContents
  url: string
  title: string
}

interface NavCaps {
  canGoBack: boolean
  canGoForward: boolean
}

const tabs = new Map<string, TabEntry>()
const orderByAccount = new Map<string, string[]>()
const activeByAccount = new Map<string, string | null>()

let openAccountId: string | null = null
let activeTabId: string | null = null
let attachedTabId: string | null = null
let lastBounds: ListingViewBounds | null = null
let stateError: string | null = null
let tabSeq = 0

function getAccounts(): ListingAccount[] {
  return normalizeListingAccounts(getSetting('listingAccounts'))
}

export function getListingAccounts(): ListingAccount[] {
  return getAccounts()
}

/** Validate before writing so a malformed renderer payload cannot reach the store. */
export function setListingAccounts(raw: unknown): ListingAccount[] {
  const accounts = normalizeListingAccounts(raw)
  setSetting('listingAccounts', accounts)
  return accounts
}

function navCaps(wc: WebContents): NavCaps {
  try {
    const modern = (wc as unknown as {
      navigationHistory?: { canGoBack(): boolean; canGoForward(): boolean }
    }).navigationHistory
    if (modern) return { canGoBack: modern.canGoBack(), canGoForward: modern.canGoForward() }
    const legacy = wc as unknown as { canGoBack?: () => boolean; canGoForward?: () => boolean }
    return {
      canGoBack: legacy.canGoBack?.() ?? false,
      canGoForward: legacy.canGoForward?.() ?? false
    }
  } catch {
    return { canGoBack: false, canGoForward: false }
  }
}

function goInHistory(wc: WebContents, direction: 'back' | 'forward'): void {
  const modern = (wc as unknown as {
    navigationHistory?: { goBack(): void; goForward(): void }
  }).navigationHistory
  if (modern) {
    if (direction === 'back') modern.goBack()
    else modern.goForward()
    return
  }
  const legacy = wc as unknown as { goBack?: () => void; goForward?: () => void }
  if (direction === 'back') legacy.goBack?.()
  else legacy.goForward?.()
}

function defaultBounds(): ListingViewBounds {
  const win = getMainWindow()
  const [width, height] = win ? win.getContentSize() : [1200, 800]
  return {
    x: Math.round(width * 0.4),
    y: 96,
    width: Math.round(width * 0.6),
    height: Math.max(1, height - 96)
  }
}

function applyBounds(): void {
  const win = getMainWindow()
  const entry = attachedTabId ? tabs.get(attachedTabId) : null
  if (!win || !entry || entry.wc.isDestroyed()) return
  const bounds = lastBounds ?? defaultBounds()
  try {
    entry.view.setBounds({
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height))
    })
  } catch (err) {
    logger.warn('listing.view', 'failed to apply view bounds', { error: errorMessage(err) })
  }
}

function persist(): void {
  let state: ListingTabsState = readListingTabs()
  for (const [accountId, ids] of orderByAccount) {
    const snapshots: ListingTabSnapshot[] = []
    for (const id of ids) {
      const entry = tabs.get(id)
      if (!entry || entry.wc.isDestroyed()) continue
      snapshots.push({
        id: entry.tabId,
        accountId,
        url: isAllowedListingUrl(entry.url) ? entry.url : 'about:blank',
        title: entry.title
      })
    }
    state = mergeAccountTabs(state, accountId, snapshots, activeByAccount.get(accountId) ?? null)
  }
  writeListingTabs(state)
}

export function getListingBrowserState(): ListingBrowserState {
  const account = getAccounts().find(item => item.id === openAccountId)
  const ids = openAccountId ? (orderByAccount.get(openAccountId) ?? []) : []
  const tabViews: ListingTabView[] = []
  for (const id of ids) {
    const entry = tabs.get(id)
    if (!entry || entry.wc.isDestroyed()) continue
    const caps = navCaps(entry.wc)
    tabViews.push({
      tabId: entry.tabId,
      accountId: entry.accountId,
      url: entry.url,
      title: entry.title,
      canGoBack: caps.canGoBack,
      canGoForward: caps.canGoForward
    })
  }
  const active = activeTabId ? tabs.get(activeTabId) : undefined
  const caps = active ? navCaps(active.wc) : { canGoBack: false, canGoForward: false }
  return {
    open: openAccountId !== null,
    accountId: openAccountId,
    accountLabel: account?.label ?? '',
    tabs: tabViews,
    activeTabId: attachedTabId,
    address: active?.url ?? '',
    canGoBack: caps.canGoBack,
    canGoForward: caps.canGoForward,
    error: stateError
  }
}

function broadcast(): ListingBrowserState {
  const snapshot = getListingBrowserState()
  broadcastToWindows('listing:tabs', snapshot)
  persist()
  return snapshot
}

function createTab(accountId: string, url: string, options: { tabId?: string; title?: string } = {}): string | null {
  const account = getAccounts().find(item => item.id === accountId)
  if (!account) return null
  const target = isAllowedListingUrl(url) ? url : (account.publishUrl || DEFAULT_PUBLISH_URL[account.platform])
  const tabId = options.tabId ?? `${accountId}-t${++tabSeq}`
  if (tabs.has(tabId)) return tabId

  const partition = accountPartition(accountId)
  session.fromPartition(partition).setUserAgent(LISTING_CHROME_UA)
  const view = new WebContentsView({
    webPreferences: {
      partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  const wc = view.webContents
  const entry: TabEntry = { tabId, accountId, view, wc, url: target, title: options.title ?? '' }
  tabs.set(tabId, entry)
  const ids = orderByAccount.get(accountId) ?? []
  ids.push(tabId)
  orderByAccount.set(accountId, ids)

  wc.on('will-navigate', (event, nextUrl) => {
    if (isAllowedListingUrl(nextUrl)) return
    event.preventDefault()
    stateError = `已阻止跳转到非平台地址：${nextUrl.slice(0, 120)}`
    logger.warn('listing.view', 'blocked navigation', { tabId, url: nextUrl.slice(0, 200) })
    broadcast()
  })
  wc.on('did-navigate', (_event, nextUrl) => {
    entry.url = nextUrl
    broadcast()
  })
  wc.on('page-title-updated', (_event, title) => {
    entry.title = title
    broadcast()
  })
  wc.on('did-finish-load', () => {
    entry.url = wc.getURL()
    stateError = null
    broadcast()
  })
  wc.on('did-fail-load', (_event, code, description) => {
    logger.warn('listing.view', 'page load failed', { tabId, code, description })
  })
  /** Popups become tabs instead of frameless Electron windows. */
  wc.setWindowOpenHandler(({ url: popupUrl }) => {
    if (!isAllowedListingUrl(popupUrl)) {
      logger.warn('listing.view', 'blocked popup', { tabId, url: String(popupUrl).slice(0, 200) })
      return { action: 'deny' }
    }
    const created = createTab(accountId, popupUrl)
    if (created && openAccountId === accountId) activateTab(created)
    return { action: 'deny' }
  })

  void wc.loadURL(target).catch(err => {
    logger.warn('listing.view', 'loadURL failed', { tabId, error: errorMessage(err) })
  })
  return tabId
}

function activateTab(tabId: string): boolean {
  const entry = tabs.get(tabId)
  const win = getMainWindow()
  if (!entry || !win || entry.wc.isDestroyed()) return false
  if (attachedTabId && attachedTabId !== tabId) {
    const previous = tabs.get(attachedTabId)
    if (previous) {
      try { win.contentView.removeChildView(previous.view) } catch { /* not attached */ }
    }
  }
  try { win.contentView.removeChildView(entry.view) } catch { /* not attached */ }
  win.contentView.addChildView(entry.view)
  attachedTabId = tabId
  activeTabId = tabId
  openAccountId = entry.accountId
  activeByAccount.set(entry.accountId, tabId)
  applyBounds()
  broadcast()
  return true
}

export function openListingBrowser(accountId: string, targetUrl?: string): ListingBrowserState {
  const account = getAccounts().find(item => item.id === accountId)
  if (!account) {
    stateError = '账号不存在，请先在账号管理中配置'
    return broadcast()
  }
  stateError = null
  openAccountId = accountId
  let ids = orderByAccount.get(accountId) ?? []
  if (ids.length === 0) {
    const stored = readListingTabs().accounts[accountId]
    if (stored?.tabs.length) {
      for (const snapshot of stored.tabs) {
        createTab(accountId, snapshot.url, { tabId: snapshot.id, title: snapshot.title })
      }
    } else {
      createTab(accountId, targetUrl || account.publishUrl || DEFAULT_PUBLISH_URL[account.platform])
    }
    ids = orderByAccount.get(accountId) ?? []
  }

  // A product-specific URL (e.g. a Discogs release page) must open the right
  // page every time, even when this account already has tabs from a previous
  // product. Reuse an exact match, otherwise add a tab; recycle the oldest one
  // once the per-account cap is reached.
  if (targetUrl && isAllowedListingUrl(targetUrl)) {
    const existing = ids.find(id => {
      const entry = tabs.get(id)
      return entry && !entry.wc.isDestroyed() && entry.url === targetUrl
    })
    if (existing) {
      activateTab(existing)
      return getListingBrowserState()
    }
    const currentIds = orderByAccount.get(accountId) ?? []
    if (currentIds.length >= MAX_LISTING_TABS_PER_ACCOUNT) {
      const recycled = currentIds[0]
      const entry = recycled ? tabs.get(recycled) : undefined
      if (recycled && entry && !entry.wc.isDestroyed()) {
        entry.url = targetUrl
        void entry.wc.loadURL(targetUrl).catch(err => {
          logger.warn('listing.view', 'recycled tab navigation failed', { error: errorMessage(err) })
        })
        activateTab(recycled)
        return getListingBrowserState()
      }
    }
    const created = createTab(accountId, targetUrl)
    if (created) activateTab(created)
    return getListingBrowserState()
  }

  const preferred = activeByAccount.get(accountId) ?? storedActive(accountId)
  const chosen = preferred && ids.includes(preferred) ? preferred : ids[ids.length - 1]
  if (chosen) activateTab(chosen)
  else broadcast()
  return getListingBrowserState()
}

function storedActive(accountId: string): string | null {
  return readListingTabs().accounts[accountId]?.activeTabId ?? null
}

export function closeListingBrowser(): ListingBrowserState {
  const win = getMainWindow()
  const entry = attachedTabId ? tabs.get(attachedTabId) : null
  if (win && entry) {
    try { win.contentView.removeChildView(entry.view) } catch { /* not attached */ }
  }
  attachedTabId = null
  activeTabId = null
  openAccountId = null
  return broadcast()
}

export function setListingBounds(bounds: ListingViewBounds): void {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return
  lastBounds = bounds
  applyBounds()
}

export function newListingTab(accountId: string, url?: string): ListingBrowserState {
  const id = openAccountId ?? accountId
  const account = getAccounts().find(item => item.id === id)
  if (!account) return getListingBrowserState()
  const created = createTab(id, url || account.publishUrl || DEFAULT_PUBLISH_URL[account.platform])
  if (created && openAccountId === id) activateTab(created)
  else broadcast()
  return getListingBrowserState()
}

export function activateListingTab(tabId: string): ListingBrowserState {
  const entry = tabs.get(tabId)
  if (!entry || entry.accountId !== openAccountId) return getListingBrowserState()
  activateTab(tabId)
  return getListingBrowserState()
}

export function closeListingTab(tabId: string): ListingBrowserState {
  const entry = tabs.get(tabId)
  if (!entry) return getListingBrowserState()
  const ids = orderByAccount.get(entry.accountId) ?? []
  const index = ids.indexOf(tabId)
  if (index >= 0) ids.splice(index, 1)
  orderByAccount.set(entry.accountId, ids)
  tabs.delete(tabId)
  const win = getMainWindow()
  if (attachedTabId === tabId) {
    if (win) {
      try { win.contentView.removeChildView(entry.view) } catch { /* not attached */ }
    }
    attachedTabId = null
    activeTabId = null
  }
  try { (entry.wc as unknown as { destroy?: () => void }).destroy?.() } catch { /* already gone */ }
  if (attachedTabId === null && entry.accountId === openAccountId) {
    const next = ids[ids.length - 1]
    if (next) activateTab(next)
    else {
      const created = createTab(entry.accountId, getAccounts().find(a => a.id === entry.accountId)?.publishUrl ?? 'about:blank')
      if (created) activateTab(created)
    }
  }
  return broadcast()
}

export function navigateListing(action: 'back' | 'forward' | 'reload' | 'go', value?: string): ListingBrowserState {
  const entry = activeTabId ? tabs.get(activeTabId) : null
  if (!entry || entry.wc.isDestroyed()) return getListingBrowserState()
  const wc = entry.wc
  if (action === 'go') {
    if (!value || !isAllowedListingUrl(value)) {
      stateError = '只允许打开淘宝 / 闲鱼相关地址'
      return broadcast()
    }
    void wc.loadURL(value).catch(err => logger.warn('listing.view', 'navigation failed', { error: errorMessage(err) }))
  } else if (action === 'reload') {
    wc.reload()
  } else {
    goInHistory(wc, action)
  }
  stateError = null
  return broadcast()
}

/** Clear one account's login state and drop all of its tabs. */
export async function clearListingSession(accountId: string): Promise<void> {
  const ids = [...(orderByAccount.get(accountId) ?? [])]
  for (const id of ids) closeListingTab(id)
  orderByAccount.delete(accountId)
  activeByAccount.delete(accountId)
  if (openAccountId === accountId) closeListingBrowser()
  try {
    await session.fromPartition(accountPartition(accountId)).clearStorageData()
  } catch (err) {
    logger.warn('listing.view', 'failed to clear account session', { accountId, error: errorMessage(err) })
  }
  broadcast()
}

export function disposeListingViews(): void {
  const win = getMainWindow()
  for (const entry of tabs.values()) {
    if (win) {
      try { win.contentView.removeChildView(entry.view) } catch { /* not attached */ }
    }
    try { (entry.wc as unknown as { destroy?: () => void }).destroy?.() } catch { /* already gone */ }
  }
  tabs.clear()
  orderByAccount.clear()
  activeByAccount.clear()
  attachedTabId = null
  activeTabId = null
  openAccountId = null
}

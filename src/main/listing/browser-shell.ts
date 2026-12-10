import { session, WebContentsView, type BrowserWindow, type WebContents } from 'electron'
import {
  accountPartition,
  DEFAULT_PUBLISH_URL,
  isAllowedListingUrl,
  LISTING_CHROME_UA,
  MAX_LISTING_TABS_PER_ACCOUNT,
  mergeAccountTabs,
  normalizeListingAccounts,
  LISTING_COVER_PROGRESS_CHANNEL,
  type ListingBrowserState,
  type ListingCoverProgress,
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
import { attachCoverInjector, detachCoverInjector, resetCoverAutoFill } from './cover-injector'
// The IPC module already imports this shell; ES module live bindings keep the
// cycle safe because each side only touches the other's functions at call time.
import { getListingCoverContext, resolveCoverSource } from '../ipc/listing'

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
/**
 * A renderer overlay is open; the native view must step aside. Multiple owners
 * (账号管理 and the Taobao risk dialog) can overlap, so a set prevents one
 * dialog closing from restoring a view that the other still needs hidden.
 */
const overlayOwners = new Set<string>()

function overlayOpen(): boolean {
  return overlayOwners.size > 0
}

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

/**
 * The renderer owns the real `.listing-view-slot` rect. Until it reports one
 * through 'listing:bounds' we keep the native view at 1x1 (effectively
 * invisible) instead of guessing a hardcoded split, which never lined up with
 * the actual slot.
 */
function hiddenBounds(): ListingViewBounds {
  return { x: 0, y: 0, width: 1, height: 1 }
}

/** Only finite rects with a real width/height may show the native view. */
function isUsableBounds(bounds: ListingViewBounds | null): bounds is ListingViewBounds {
  if (!bounds || typeof bounds !== 'object') return false
  const { x, y, width, height } = bounds
  return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
}

/**
 * Seller back-ends (淘宝 / 闲鱼 / Discogs) are laid out for a desktop viewport
 * of about 1280 CSS px. The right-hand slot is usually much narrower, so the
 * page used to be clipped behind a horizontal scrollbar. Scaling the whole
 * page down makes it fit instead. Adjust this constant if a site needs more.
 */
export const LISTING_DESIGN_WIDTH = 1280
const MIN_LISTING_ZOOM = 0.5
const MAX_LISTING_ZOOM = 1

/** Pure scale-to-fit helper: never zoom past 100%, never below 50%. */
export function listingZoomFactor(slotWidth: number): number {
  if (!Number.isFinite(slotWidth) || slotWidth <= 0) return 1
  const raw = Math.min(MAX_LISTING_ZOOM, slotWidth / LISTING_DESIGN_WIDTH)
  const clamped = Math.max(MIN_LISTING_ZOOM, raw)
  return Math.round(clamped * 100) / 100
}

/** Apply the scale-to-fit zoom to one tab's WebContents. Never throws. */
function applyResponsiveZoom(entry: TabEntry, slotWidth: number): void {
  const factor = listingZoomFactor(slotWidth)
  try {
    const wc = entry.wc as unknown as {
      setZoomFactor?: (value: number) => void
      getZoomFactor?: () => number
    }
    if (typeof wc.setZoomFactor !== 'function') return
    const current = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : 1
    // Avoid churn on every resize tick, and keep a manual Ctrl +/- zoom until
    // the slot size actually changes again.
    if (Number.isFinite(current) && Math.abs(current - factor) < 0.005) return
    wc.setZoomFactor(factor)
    logger.debug('listing.view', 'responsive zoom applied', {
      tabId: entry.tabId, slotWidth, factor
    })
  } catch (err) {
    logger.warn('listing.view', 'failed to apply responsive zoom', {
      tabId: entry.tabId, error: errorMessage(err)
    })
  }
}

let resizeBoundWindow: BrowserWindow | null = null

function onWindowResize(): void {
  // The renderer normally pushes the new slot rect via its own resize listener;
  // this main-process hook is a fallback so a stale/missing report cannot leave
  // the native view covering the page after the BrowserWindow changes size.
  applyBounds()
}

function releaseResizeHook(): void {
  const win = resizeBoundWindow
  resizeBoundWindow = null
  if (!win) return
  try {
    if (!win.isDestroyed()) win.removeListener('resize', onWindowResize)
  } catch {
    /* window already gone */
  }
}

function ensureResizeHook(): void {
  const win = getMainWindow()
  if (!win || win === resizeBoundWindow) return
  releaseResizeHook()
  try {
    win.on('resize', onWindowResize)
    resizeBoundWindow = win
  } catch (err) {
    logger.warn('listing.view', 'failed to attach window resize hook', { error: errorMessage(err) })
  }
}

function applyBounds(): void {
  ensureResizeHook()
  const win = getMainWindow()
  const entry = attachedTabId ? tabs.get(attachedTabId) : null
  if (!win || !entry || entry.wc.isDestroyed()) return
  // An overlay (账号管理) lives in the renderer DOM, which a WebContentsView
  // always paints above. While it is open the view shrinks to 1x1; `lastBounds`
  // is kept so closing the overlay restores the exact same slot.
  const usable = !overlayOpen() && isUsableBounds(lastBounds)
  // Narrow inline: `lastBounds` is mutable, so a boolean alias does not keep
  // the type guard alive for TypeScript.
  const bounds: ListingViewBounds = !overlayOpen() && isUsableBounds(lastBounds)
    ? lastBounds
    : hiddenBounds()
  try {
    entry.view.setBounds({
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height))
    })
    // Fit the whole desktop-width page into the slot; skipping the 1x1 hidden
    // state avoids shrinking the page to the 50% floor before it is visible.
    if (usable) applyResponsiveZoom(entry, bounds.width)
  } catch (err) {
    logger.warn('listing.view', 'failed to apply view bounds', { error: errorMessage(err) })
  }
}

/**
 * Hide/show the attached native view while a renderer overlay is open. Tabs,
 * sessions and scroll positions stay alive; only the on-screen rect changes.
 * `owner` keeps the 账号管理 dialog and the Taobao risk dialog independent.
 */
export function setListingOverlayReason(owner: 'accounts' | 'taobao-risk', open: boolean): boolean {
  if (open) overlayOwners.add(owner)
  else overlayOwners.delete(owner)
  logger.debug('listing.view', 'overlay visibility changed', { owner, overlayOpen: overlayOpen() })
  applyBounds()
  return overlayOpen()
}

export function setListingOverlayOpen(open: boolean): boolean {
  return setListingOverlayReason('accounts', open === true)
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

  // Hide the native view until the renderer reports a usable slot rect.
  try {
    view.setBounds(hiddenBounds())
    ensureResizeHook()
  } catch (err) {
    logger.warn('listing.view', 'failed to hide new view', { tabId, error: errorMessage(err) })
  }

  // Zero-disk cover injection. Each tab owns its own wc.debugger; the cover
  // context arrives through a callback so no CDP state is shared across tabs.
  // The current Feishu row is resolved at chooser time so a re-archive cannot
  // leave a stale token / old CDN URL bound to this tab.
  // Progress frames are broadcast to the renderer; the channel carries the
  // tabId so the 上架 page can ignore frames from inactive tabs.
  attachCoverInjector(wc, tabId, (id) => {
    try {
      return getListingCoverContext(id)
    } catch (err) {
      logger.warn('listing.view', 'failed to read cover context', {
        tabId: id,
        error: errorMessage(err)
      })
      return null
    }
  }, (progress: ListingCoverProgress) => {
    broadcastToWindows(LISTING_COVER_PROGRESS_CHANNEL, progress)
  }, resolveCoverSource)

  wc.on('will-navigate', (event, nextUrl) => {
    if (isAllowedListingUrl(nextUrl)) return
    event.preventDefault()
    stateError = `已阻止跳转到非平台地址：${nextUrl.slice(0, 120)}`
    logger.warn('listing.view', 'blocked navigation', { tabId, url: nextUrl.slice(0, 200) })
    broadcast()
  })
  wc.on('did-navigate', (_event, nextUrl) => {
    entry.url = nextUrl
    // A navigation swaps the page target: re-send Page.enable + interception
    // and give the new page its own single automatic cover fill.
    resetCoverAutoFill(wc)
    // Chromium resets the zoom factor on navigation; re-apply scale-to-fit.
    applyBounds()
    broadcast()
  })
  wc.on('page-title-updated', (_event, title) => {
    entry.title = title
    broadcast()
  })
  wc.on('did-finish-load', () => {
    entry.url = wc.getURL()
    stateError = null
    resetCoverAutoFill(wc)
    // Re-apply scale-to-fit once the real page (not about:blank) has loaded.
    applyBounds()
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

export function setListingBounds(bounds: ListingViewBounds | null): void {
  // Keep the IPC contract forgiving: malformed/null bounds never throw and
  // never replace a previously valid rect. The view stays hidden (1x1) until
  // the renderer reports a usable .listing-view-slot rect.
  try {
    if (bounds === null || bounds === undefined) {
      lastBounds = null
      applyBounds()
      return
    }
    if (!isUsableBounds(bounds)) return
    lastBounds = { ...bounds }
    applyBounds()
  } catch (err) {
    logger.warn('listing.view', 'failed to set listing bounds', { error: errorMessage(err) })
  }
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
  // Detach CDP before destroying the WebContents, otherwise the debugger and
  // its held file-chooser listener outlive the tab.
  detachCoverInjector(entry.wc)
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
    detachCoverInjector(entry.wc)
    try { (entry.wc as unknown as { destroy?: () => void }).destroy?.() } catch { /* already gone */ }
  }
  releaseResizeHook()
  lastBounds = null
  overlayOwners.clear()
  tabs.clear()
  orderByAccount.clear()
  activeByAccount.clear()
  attachedTabId = null
  activeTabId = null
  openAccountId = null
}

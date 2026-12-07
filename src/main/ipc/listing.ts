import { ipcMain } from 'electron'
import {
  isAllowedListingUrl,
  isValidFeishuFileToken,
  type ListingActionResult,
  type ListingCoverContext,
  type ListingViewBounds
} from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { loadAttachmentImage } from '../feishu/attachment-image'
import { loadAttachmentThumbnail, normalizeAttachmentSize } from '../feishu/attachment-thumbnail'
import { readListingDetail } from '../feishu/archive-detail'
import { readListingArchive } from '../feishu/archive-cache'
import { setListingListed } from '../feishu/listed'
import * as browser from '../listing/browser-shell'
import { resetCoverAutoFill } from '../listing/cover-injector'
import { logger } from '../logger'

/**
 * Cover of the product currently open in the 上架 drawer. A tab-specific entry
 * wins; a context posted without a tabId becomes the default used by every tab
 * (and clears stale per-tab entries so an old cover cannot leak to a new
 * product). Kept in main memory only — nothing is ever written to disk.
 */
const coverContextByTab = new Map<string, ListingCoverContext>()
let defaultCoverContext: ListingCoverContext | null = null
/** Product whose cover is currently bound; a change starts a new quota. */
let lastCoverCatalog: string | null = null

/** Read by browser-shell and handed to the per-tab cover injector. */
export function getListingCoverContext(tabId: string | null): ListingCoverContext | null {
  if (typeof tabId === 'string' && tabId) {
    const specific = coverContextByTab.get(tabId)
    if (specific) return specific
  }
  return defaultCoverContext
}

/**
 * Cover source of the CURRENT Feishu row for one catalog number. The renderer's
 * summary can lag behind a re-archive (5-minute archive/detail caches, SWR and
 * untrusted reads), so the injector asks for the authoritative token and URL at
 * the moment a file chooser is captured instead of trusting the bound context.
 */
export interface ResolvedCoverSource {
  attachmentToken: string | null
  coverUrl: string | null
}

/** Defensive normalization: the detail row crosses the Feishu API boundary. */
function coverSourceOf(item: {
  catalogNumber: string
  coverFileToken: string | null
  coverUrl: string | null
}): ResolvedCoverSource {
  const rawUrl = typeof item.coverUrl === 'string' ? item.coverUrl.trim() : ''
  return {
    attachmentToken: isValidFeishuFileToken(item.coverFileToken) ? item.coverFileToken : null,
    coverUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl.slice(0, 2048) : null
  }
}

/**
 * Never throws and never forces a network read on a warm cache. `undefined`
 * means "source unavailable/ambiguous, keep the renderer's context" — notably
 * when BOTH fields are absent (a stale field-set snapshot may have omitted the
 * coverUrl column) or when the detail read failed.
 */
export async function resolveCoverSource(catalogNumber: string): Promise<ResolvedCoverSource | undefined> {
  const catalog = typeof catalogNumber === 'string' ? catalogNumber.trim().slice(0, 200) : ''
  if (!catalog) return undefined
  try {
    let result = await readListingDetail(catalog)
    // SWR served an expired entry and kicked off a forced read in the background;
    // join it once (inflight dedupe makes this the same request).
    if (result.status === 'ok' && result.item && result.stale) {
      result = await readListingDetail(catalog, { force: true })
      // A second SWR entry is still not authoritative; never loop on it.
      if (result.stale) return undefined
    }
    if (result.status !== 'ok' || !result.item) return undefined
    const item = result.item
    if (item.catalogNumber.toUpperCase() !== catalog.toUpperCase()) return undefined
    const source = coverSourceOf(item)
    if (!source.attachmentToken && !source.coverUrl) {
      logger.debug('listing.cover', 'cover source ambiguous; keeping bound context')
      return undefined
    }
    return source
  } catch (err) {
    logger.warn('listing.cover', 'cover source lookup failed', { error: errorMessage(err) })
    return undefined
  }
}

export function registerListingIpc(): void {
  ipcMain.handle('listing:archive', (_event, options?: unknown) => readListingArchive({
    force: typeof options === 'object' && options !== null && !Array.isArray(options) &&
      (options as Record<string, unknown>).force === true
  }))

  /** Full row for one product, read on demand by the 上架 drawer. */
  ipcMain.handle('listing:archive-detail', (_event, options?: unknown) => {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      return Promise.resolve({ status: 'error', item: null, message: '无效的详情请求' })
    }
    const payload = options as Record<string, unknown>
    return readListingDetail(
      typeof payload.catalogNumber === 'string' ? payload.catalogNumber : '',
      { force: payload.force === true }
    )
  })

  ipcMain.handle('listing:set-listed', (
    _event,
    catalogNumber: string,
    listed: boolean,
    recordId?: string
  ): Promise<ListingActionResult> => setListingListed(
    String(catalogNumber ?? ''),
    listed === true,
    typeof recordId === 'string' ? recordId : undefined
  ))

  ipcMain.handle('listing:accounts', () => browser.getListingAccounts())
  ipcMain.handle('listing:set-accounts', (_event, raw: unknown) => browser.setListingAccounts(raw))
  ipcMain.handle('listing:clear-session', async (_event, accountId: string) => {
    await browser.clearListingSession(String(accountId ?? ''))
    return true
  })

  ipcMain.handle('listing:open', (_event, accountId: string, url?: string) =>
    browser.openListingBrowser(String(accountId ?? ''), url))
  ipcMain.handle('listing:close', () => browser.closeListingBrowser())
  ipcMain.handle('listing:state', () => browser.getListingBrowserState())

  // Bind / clear the cover used to fill a captured file chooser from memory.
  // Always returns true: a bad renderer payload must never break the drawer.
  ipcMain.handle('listing:set-cover-context', (
    _event,
    context: ListingCoverContext | null
  ): boolean => {
    if (context === null || context === undefined) {
      coverContextByTab.clear()
      defaultCoverContext = null
      lastCoverCatalog = null
      logger.debug('listing.cover', 'cover context cleared')
      return true
    }
    if (typeof context !== 'object' || Array.isArray(context)) {
      logger.warn('listing.cover', 'invalid cover context payload ignored')
      return true
    }

    // Defensive normalization: the payload crosses the preload boundary. Keep
    // only public http(s) image URLs so a tampered value cannot steer the
    // network fetch (which additionally rejects private networks).
    const rawCatalog = typeof context.catalogNumber === 'string' ? context.catalogNumber : ''
    const rawUrl = typeof context.coverUrl === 'string' ? context.coverUrl.trim() : ''
    const rawTabId = typeof context.tabId === 'string' ? context.tabId.trim() : ''
    const normalized: ListingCoverContext = {
      catalogNumber: rawCatalog.trim().slice(0, 200),
      coverUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl.slice(0, 2048) : null,
      attachmentToken: isValidFeishuFileToken(context.attachmentToken) ? context.attachmentToken : null,
      tabId: rawTabId.slice(0, 120) || null
    }

    // The 上架 workspace switches products without touching the WebContentsView.
    // Treat a new product like a new page session: its cover gets one automatic
    // fill, every later upload stays native. Repeated posts for the SAME product
    // (cover/token/tab changes) must not re-arm the quota.
    if (lastCoverCatalog !== normalized.catalogNumber) {
      resetCoverAutoFill()
      logger.debug('listing.cover', 'product changed; auto cover quota re-armed')
    }
    lastCoverCatalog = normalized.catalogNumber

    if (normalized.tabId) {
      coverContextByTab.set(normalized.tabId, normalized)
    } else {
      // No tabId means a product-wide context: drop stale per-tab bindings so
      // an older product's cover can never win in another tab.
      coverContextByTab.clear()
    }
    // Always refresh the fallback so a tab without its own binding still gets
    // the most recently selected product instead of an empty context.
    defaultCoverContext = normalized
    // Host/catalog number are not secrets; the full signed URL never reaches logs.
    logger.debug('listing.cover', 'cover context updated', {
      tabId: normalized.tabId ?? null,
      hasCover: Boolean(normalized.coverUrl),
      hasAttachment: Boolean(normalized.attachmentToken)
    })
    return true
  })

  /**
   * Locally uploaded covers have no URL; the renderer asks for a small JPEG
   * thumbnail. Legacy callers that omit size still get the original bytes.
   */
  ipcMain.handle('listing:cover-attachment', async (
    _event,
    token: unknown,
    size?: unknown
  ): Promise<{ base64: string; mimeType: string } | null> => {
    if (!isValidFeishuFileToken(token)) return null
    if (size === undefined) {
      const image = await loadAttachmentImage(token)
      return image
        ? { base64: image.buffer.toString('base64'), mimeType: image.mimeType }
        : null
    }
    return loadAttachmentThumbnail(token, normalizeAttachmentSize(size))
  })

  ipcMain.handle('listing:bounds', (_event, bounds: ListingViewBounds) => {
    browser.setListingBounds(bounds)
    return true
  })
  /** Renderer overlays cannot paint above the native view; hide it on demand. */
  ipcMain.handle('listing:overlay', (_event, open: unknown): boolean =>
    browser.setListingOverlayOpen(open === true))
  ipcMain.handle('listing:new-tab', (_event, accountId: string, url?: string) =>
    browser.newListingTab(String(accountId ?? ''), url))
  ipcMain.handle('listing:activate-tab', (_event, tabId: string) =>
    browser.activateListingTab(String(tabId ?? '')))
  ipcMain.handle('listing:close-tab', (_event, tabId: string) =>
    browser.closeListingTab(String(tabId ?? '')))
  ipcMain.handle('listing:navigate', (_event, action: string, value?: string) => {
    if (!['back', 'forward', 'reload', 'go'].includes(action)) return browser.getListingBrowserState()
    return browser.navigateListing(action as 'back' | 'forward' | 'reload' | 'go', value)
  })

  // Guard against a renderer trying to open an arbitrary URL through the view.
  ipcMain.handle('listing:is-allowed-url', (_event, url: string) => isAllowedListingUrl(String(url ?? '')))
}

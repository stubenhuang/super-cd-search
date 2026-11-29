import { clipboard, dialog, ipcMain, nativeImage } from 'electron'
import { writeFile } from 'fs/promises'
import { isAllowedListingUrl, type ListingActionResult, type ListingViewBounds } from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { loadListingArchive } from '../feishu/archive-list'
import { setListingListed } from '../feishu/listed'
import { downloadImage } from '../image'
import * as browser from '../listing/browser-shell'
import { logger } from '../logger'

/** Only public product images; loopback/private hosts are rejected downstream. */
async function fetchListingImage(url: string, size = 1000) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null
  return downloadImage(url, size, false)
}

export function registerListingIpc(): void {
  ipcMain.handle('listing:archive', async () => loadListingArchive())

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
  ipcMain.handle('listing:bounds', (_event, bounds: ListingViewBounds) => {
    browser.setListingBounds(bounds)
    return true
  })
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

  ipcMain.handle('listing:copy-image', async (_event, url: string): Promise<ListingActionResult> => {
    try {
      const image = await fetchListingImage(url)
      if (!image) return { ok: false, message: '图片下载失败或链接已失效' }
      const native = nativeImage.createFromDataURL(`data:${image.mimeType};base64,${image.base64}`)
      if (native.isEmpty()) return { ok: false, message: '图片格式无法识别' }
      clipboard.writeImage(native)
      return { ok: true }
    } catch (err) {
      logger.warn('listing.image', 'failed to copy image', { error: errorMessage(err) })
      return { ok: false, message: errorMessage(err) }
    }
  })

  ipcMain.handle('listing:save-image', async (_event, url: string, name?: string): Promise<ListingActionResult> => {
    try {
      const image = await fetchListingImage(url)
      if (!image) return { ok: false, message: '图片下载失败或链接已失效' }
      const result = await dialog.showSaveDialog({
        title: '保存商品图片',
        defaultPath: typeof name === 'string' && name.trim() ? name.trim() : 'cover.jpg',
        filters: [{ name: 'Images', extensions: ['jpg', 'png', 'webp'] }]
      })
      if (result.canceled || !result.filePath) return { ok: false, message: '已取消' }
      await writeFile(result.filePath, Buffer.from(image.base64, 'base64'))
      return { ok: true, path: result.filePath }
    } catch (err) {
      logger.warn('listing.image', 'failed to save image', { error: errorMessage(err) })
      return { ok: false, message: errorMessage(err) }
    }
  })

  // Guard against a renderer trying to open an arbitrary URL through the view.
  ipcMain.handle('listing:is-allowed-url', (_event, url: string) => isAllowedListingUrl(String(url ?? '')))
}

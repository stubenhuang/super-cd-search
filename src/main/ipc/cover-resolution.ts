import { ipcMain } from 'electron'
import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'
import { getCoverResolution, getOriginalCover } from '../image/resolution'

/** Read-only cover inspection; the same URL guard as `fetchImage` applies. */
export function registerCoverResolutionIpc(): void {
  ipcMain.handle('image:resolution', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) return null
    return getCoverResolution(url, false)
  })

  ipcMain.handle('image:original', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) return null
    return getOriginalCover(url, false)
  })
}

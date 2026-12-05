import { ipcMain } from 'electron'
import { isPrivateNetworkUrl, isSafeExternalUrl } from '../security/urls'
import { analyzeCoverClarity, getOriginalCover } from '../image/clarity'

/** Read-only cover inspection; the same URL guard as `fetchImage` applies. */
export function registerCoverClarityIpc(): void {
  ipcMain.handle('image:clarity', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) return null
    return analyzeCoverClarity(url, false)
  })

  ipcMain.handle('image:original', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url) || isPrivateNetworkUrl(url)) return null
    return getOriginalCover(url, false)
  })
}

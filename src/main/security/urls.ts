/** Main-process URL policy; the shared checks also guard renderer link cells. */
export { isSafeExternalUrl, isPrivateNetworkUrl, isOpenableExternalUrl } from '../../shared/url-safety'

/** Only the exact Vite development origin may remain inside the app window. */
export function isAllowedRendererNavigation(value: string, devServerUrl?: string): boolean {
  if (!devServerUrl) return false
  try {
    return new URL(value).origin === new URL(devServerUrl).origin
  } catch {
    return false
  }
}

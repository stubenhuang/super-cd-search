import { getSetting } from './index'

/** Shape Playwright's `chromium.launch({ proxy })` accepts. */
export interface SocksProxy {
  server: string
}

/**
 * Verification scripts run outside Electron, so they inject their own proxy;
 * the app never sets this and always reads the encrypted settings instead.
 */
let override: SocksProxy | null | undefined

export function setSocksProxyOverride(value: SocksProxy | null): void {
  override = value
}

export function clearSocksProxyOverride(): void {
  override = undefined
}

/**
 * Single source of truth for the app's SOCKS proxy: browserPool, proxyFetch
 * (throttledFetch + Apify) and electron-updater must use the same egress.
 * Deliberately free of Electron imports so the pure-Node bench script can stub
 * only `electron-store`.
 */
export function readSocksProxyAddress(): { host: string; port: number } | null {
  if (override !== undefined) {
    if (!override) return null
    const parsed = new URL(override.server)
    return { host: parsed.hostname, port: Number(parsed.port || 1080) }
  }
  const enabled = getSetting('proxyEnabled')
  const host = getSetting('proxyHost')
  const port = getSetting('proxyPort')
  return enabled && host && port ? { host, port } : null
}

/** Stable identity of the current egress; `direct` means no app proxy. */
export function socksProxySignature(): string {
  const address = readSocksProxyAddress()
  return address ? `socks5://${address.host}:${address.port}` : 'direct'
}

export function readSocksProxy(): SocksProxy | null {
  const signature = socksProxySignature()
  return signature === 'direct' ? null : { server: signature }
}

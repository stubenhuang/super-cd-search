/**
 * Shared external-URL policy. Both the main process (shell.openExternal / IPC)
 * and the renderer (which decides whether to render a clickable link) use it,
 * so a blocked URL never becomes a dead "打开链接" anchor.
 */

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:'])

export function isSafeExternalUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(value).protocol)
  } catch {
    return false
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = parts
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
}

/** Reject loopback/link-local/private literal hosts exposed through renderer IPC. */
export function isPrivateNetworkUrl(value: string): boolean {
  try {
    // WHATWG URL keeps trailing dots on domain hosts (it strips them for IPv4).
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
    if (hostname.includes(':')) {
      if (hostname === '::1' || hostname === '::' || hostname.startsWith('fe80:') ||
        hostname.startsWith('fc') || hostname.startsWith('fd')) return true
      // Only global-unicast IPv6 (2000::/3) is public; every other literal
      // (link-local, site-local, IPv4-mapped/translated, ...) fails closed.
      const firstHextet = parseInt(hostname.split(':')[0], 16)
      return !(firstHextet >= 0x2000 && firstHextet <= 0x3fff)
    }
    return isPrivateIpv4(hostname)
  } catch {
    return true
  }
}

/** URLs the app may hand to `shell.openExternal`, including renderer IPC links. */
export function isOpenableExternalUrl(value: unknown): value is string {
  return isSafeExternalUrl(value) && !isPrivateNetworkUrl(value)
}

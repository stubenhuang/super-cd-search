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
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
    if (hostname.includes(':')) {
      if (hostname === '::1' || hostname === '::' || hostname.startsWith('fe80:') ||
        hostname.startsWith('fc') || hostname.startsWith('fd')) return true
      // WHATWG URL normalizes IPv4-mapped IPv6 literals to hex groups.
      const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(hostname)
      if (mapped) {
        const high = parseInt(mapped[1], 16)
        const low = parseInt(mapped[2], 16)
        return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
      }
      const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(hostname)
      if (mappedDotted) return isPrivateIpv4(mappedDotted[1])
      return false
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

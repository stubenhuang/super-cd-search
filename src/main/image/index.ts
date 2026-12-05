import { errorMessage } from '../../shared/utils'
import { app, nativeImage } from 'electron'
import { createHash } from 'crypto'
import { mkdir, readFile, readdir, writeFile, stat, unlink } from 'fs/promises'
import { join } from 'path'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { request } from 'http'
import { request as httpsRequest } from 'https'
import { getSetting } from '../settings'
import { logger } from '../logger'
import { isPrivateNetworkUrl } from '../security/urls'

const DEFAULT_SIZE = 160
const JPEG_QUALITY = 80
const TIMEOUT_MS = 15000
const CACHE_LIMIT = 200
const DISK_TTL = 24 * 60 * 60 * 1000 // 1 day
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_REDIRECTS = 5
const MAX_NETWORK_CONCURRENCY = 6
const MAX_DISK_CACHE_BYTES = 250 * 1024 * 1024
const MAX_DISK_CACHE_FILES = 1000

export interface DownloadImageResult {
  base64: string
  mimeType: string
}

interface CacheEntry extends DownloadImageResult {
  fetchedAt: number
}

const lruCache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<DownloadImageResult | null>>()
const rawInflight = new Map<string, Promise<{ buffer: Buffer; mimeType: string } | null>>()
/** In-flight dedupe for the zero-disk original-byte fetch (kept separate from downloadImage). */
const imageBufferInflight = new Map<string, Promise<{ buffer: Buffer; mimeType: string } | null>>()
const networkWaiters: Array<() => void> = []
let activeNetworkRequests = 0
let diskPruneRunning = false
let diskWriteCount = 0

/**
 * Taobao/Xianyu product images are served from alicdn.com subdomains. Some of
 * them (e.g. g.earch.alicdn.com) present a TLS chain Node rejects, so cover
 * images silently fail to load. Skip certificate verification for those image
 * hosts ONLY — never set NODE_TLS_REJECT_UNAUTHORIZED globally, because this
 * same process also sends the Apify token and LLM API keys over TLS.
 */
export function shouldSkipCertificateVerification(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'alicdn.com' || host.endsWith('.alicdn.com')
}

/**
 * Get referer header based on image URL domain
 */
function getReferer(url: string): string {
  const hostname = new URL(url).hostname

  if (hostname.includes('kojimarokuon.com')) return 'https://kojimarokuon.com/'
  if (hostname.includes('discogs.com')) return 'https://www.discogs.com/'
  if (hostname.includes('ebay')) return 'https://www.ebay.com/'
  if (hostname.includes('cdjapan.co.jp')) return 'https://www.cdjapan.co.jp/'
  if (hostname.includes('suruga-ya.jp')) return 'https://www.suruga-ya.jp/'
  if (hostname.includes('auctions.yahoo.co.jp') || hostname.includes('yahoo.co.jp')) return 'https://auctions.yahoo.co.jp/'
  if (hostname.includes('mercdn.net') || hostname.includes('jp.mercari.com')) return 'https://jp.mercari.com/'
  if (hostname.includes('goofish.com')) return 'https://www.goofish.com/'
  // alicdn hosts both taobao and goofish product images.
  if (hostname.includes('alicdn.com')) return 'https://www.taobao.com/'

  return ''
}

function cacheKey(url: string, size: number): string {
  return `${size}:${url}`
}

function touchCache(key: string, entry: CacheEntry): void {
  lruCache.delete(key)
  lruCache.set(key, entry)
  if (lruCache.size > CACHE_LIMIT) {
    const oldest = lruCache.keys().next().value
    if (oldest !== undefined) lruCache.delete(oldest)
  }
}

/** Clear only the in-memory cache; on-disk files are kept. Used by tests. */
export function clearImageCache(): void {
  lruCache.clear()
}

function getImageCacheDir(): string {
  return join(app.getPath('userData'), 'image-cache')
}

function urlHash(url: string): string {
  return createHash('sha1').update(url).digest('hex')
}

export function extForMimeType(mimeType: string): string {
  if (mimeType.includes('png')) return 'png'
  if (mimeType.includes('gif')) return 'gif'
  if (mimeType.includes('webp')) return 'webp'
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'jpg'
  if (mimeType.includes('bmp')) return 'bmp'
  return 'bin'
}

function mimeTypeFromExt(ext: string): string {
  switch (ext) {
    case 'png': return 'image/png'
    case 'gif': return 'image/gif'
    case 'webp': return 'image/webp'
    case 'jpg': return 'image/jpeg'
    case 'bmp': return 'image/bmp'
    default: return 'application/octet-stream'
  }
}

/**
 * Read the original bytes of a previously downloaded image from disk, if the
 * file still exists and is within the 1-day TTL. Expired files are deleted.
 * `storageKey` is either a public image URL or a namespaced attachment key.
 */
async function readDiskCache(storageKey: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const base = join(getImageCacheDir(), urlHash(storageKey))

  for (const ext of ['jpg', 'png', 'gif', 'webp', 'bmp', 'bin']) {
    const file = `${base}.${ext}`
    try {
      const fileStat = await stat(file)
      if (Date.now() - fileStat.mtimeMs > DISK_TTL) {
        try { await unlink(file) } catch { /* ignore */ }
        continue
      }
      return { buffer: await readFile(file), mimeType: mimeTypeFromExt(ext) }
    } catch {
      // Try the next extension / report a miss.
    }
  }

  return null
}

/** Persist the original downloaded bytes so later requests skip the network. */
async function writeDiskCache(storageKey: string, buffer: Buffer, mimeType: string): Promise<void> {
  try {
    const dir = getImageCacheDir()
    await mkdir(dir, { recursive: true })
    const file = join(dir, `${urlHash(storageKey)}.${extForMimeType(mimeType)}`)
    await writeFile(file, buffer)
    diskWriteCount++
    if (diskWriteCount === 1 || diskWriteCount % 25 === 0) void pruneDiskCache(dir)
  } catch (err) {
    logger.warn('image', 'failed to write image cache', { error: errorMessage(err) })
  }
}

/** Shared TTL/dir/quota for every image source that reuses this disk cache. */
export const IMAGE_DISK_TTL_MS = DISK_TTL

/** Thin wrappers so other sources can use the same namespaced disk cache. */
export function readImageDiskCache(storageKey: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  return readDiskCache(storageKey)
}

export function writeImageDiskCache(storageKey: string, buffer: Buffer, mimeType: string): Promise<void> {
  return writeDiskCache(storageKey, buffer, mimeType)
}

/** Test hook: reset the prune counter/flag between cases. */
export function resetImageDiskCacheState(): void {
  diskWriteCount = 0
  diskPruneRunning = false
}

async function pruneDiskCache(dir: string): Promise<void> {
  if (diskPruneRunning) return
  diskPruneRunning = true
  try {
    const names = await readdir(dir)
    const files = (await Promise.all(names.map(async name => {
      const path = join(dir, name)
      try {
        const fileStat = await stat(path)
        return fileStat.isFile() ? { path, size: fileStat.size, mtimeMs: fileStat.mtimeMs } : null
      } catch {
        return null
      }
    }))).filter((file): file is { path: string; size: number; mtimeMs: number } => file !== null)

    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let totalBytes = files.reduce((sum, file) => sum + file.size, 0)
    let remainingFiles = files.length
    for (const file of files) {
      const expired = Date.now() - file.mtimeMs > DISK_TTL
      if (!expired && totalBytes <= MAX_DISK_CACHE_BYTES && remainingFiles <= MAX_DISK_CACHE_FILES) break
      try {
        await unlink(file.path)
        totalBytes -= file.size
        remainingFiles--
      } catch {
        // Another request may already have removed it.
      }
    }
  } catch (err) {
    logger.warn('image', 'failed to prune image cache', { error: errorMessage(err) })
  } finally {
    diskPruneRunning = false
  }
}

/**
 * Downscale the downloaded buffer to a small JPEG so the base64 payload sent
 * over IPC stays tiny. Falls back to the raw buffer when decoding fails.
 */
function processImage(buffer: Buffer, mimeType: string, size: number): DownloadImageResult {
  try {
    const image = nativeImage.createFromBuffer(buffer)
    if (!image.isEmpty()) {
      const resized = image.resize({ width: size })
      const jpeg = resized.toJPEG(JPEG_QUALITY)
      if (jpeg && jpeg.length > 0) {
        return { base64: jpeg.toString('base64'), mimeType: 'image/jpeg' }
      }
    }
  } catch (err) {
    logger.warn('image', 'failed to resize image, using raw buffer', { error: errorMessage(err) })
  }

  return { base64: buffer.toString('base64'), mimeType }
}

/** Reused by the Feishu attachment thumbnail path. */
export { processImage as processImageForSize }

async function withNetworkSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeNetworkRequests >= MAX_NETWORK_CONCURRENCY) {
    await new Promise<void>(resolve => networkWaiters.push(resolve))
  }
  activeNetworkRequests++
  try {
    return await task()
  } finally {
    activeNetworkRequests--
    networkWaiters.shift()?.()
  }
}

function fetchBuffer(url: string, redirectCount = 0, allowPrivateNetwork = true): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const proxyEnabled = getSetting('proxyEnabled')
  const proxyHost = getSetting('proxyHost')
  const proxyPort = getSetting('proxyPort')

  return new Promise((resolve) => {
    let settled = false
    const finish = (value: { buffer: Buffer; mimeType: string } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(value)
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(url)
    } catch {
      resolve(null)
      return
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      resolve(null)
      return
    }
    if (!allowPrivateNetwork && isPrivateNetworkUrl(url)) {
      resolve(null)
      return
    }
    const isHttps = parsedUrl.protocol === 'https:'
    const requestFn = isHttps ? httpsRequest : request
    const referer = getReferer(url)

    const options: any = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        ...(referer ? { Referer: referer } : {})
      }
    }

    if (isHttps && shouldSkipCertificateVerification(parsedUrl.hostname)) {
      // Only public product images travel over this connection.
      options.rejectUnauthorized = false
      logger.debug('image', 'skipping TLS verification for alicdn image host', { hostname: parsedUrl.hostname })
    }

    if (proxyEnabled && proxyHost && proxyPort) {
      options.agent = new SocksProxyAgent(`socks5://${proxyHost}:${proxyPort}`)
    }

    const req = requestFn(options, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        if (redirectCount >= MAX_REDIRECTS) {
          finish(null)
          return
        }
        clearTimeout(timeout)
        let redirectUrl: string
        try {
          redirectUrl = new URL(res.headers.location, parsedUrl).toString()
        } catch {
          finish(null)
          return
        }
        fetchBuffer(redirectUrl, redirectCount + 1, allowPrivateNetwork).then(finish)
        return
      }

      if (res.statusCode !== 200) {
        res.resume()
        finish(null)
        return
      }

      const contentLength = Number(res.headers['content-length'] || 0)
      if (contentLength > MAX_IMAGE_BYTES) {
        res.destroy()
        finish(null)
        return
      }
      const declaredMimeType = res.headers['content-type'] as string | undefined
      if (declaredMimeType && !declaredMimeType.toLowerCase().startsWith('image/')) {
        res.resume()
        finish(null)
        return
      }

      const chunks: Buffer[] = []
      let bytes = 0
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > MAX_IMAGE_BYTES) {
          res.destroy()
          finish(null)
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (bytes > MAX_IMAGE_BYTES) return
        const mimeType = declaredMimeType || 'image/jpeg'
        finish({ buffer: Buffer.concat(chunks), mimeType })
      })
    })

    const timeout = setTimeout(() => {
      req.destroy()
      finish(null)
    }, TIMEOUT_MS)

    req.on('error', (err) => {
      logger.warn('image', 'failed to download image', { url, error: errorMessage(err) })
      finish(null)
    })

    req.end()
  })
}

/**
 * Resolve the ORIGINAL bytes of a public image with one shared cache key.
 * `downloadImage`, the cover-clarity analysis and the big-image preview all go
 * through here, so a thumbnail load and an analysis of the same URL can never
 * trigger two network requests or two disk writes.
 *
 * The in-flight key keeps the `internal:` / `restricted:` split of
 * `downloadImage`: a restricted (IPC) request must never join an internal one,
 * or it could bypass the private-network SSRF guard.
 */
export function loadOriginalImage(
  url: string,
  allowPrivateNetwork = true
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  let host = ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return Promise.resolve(null)
    if (!allowPrivateNetwork && isPrivateNetworkUrl(url)) return Promise.resolve(null)
    host = parsed.hostname
  } catch {
    return Promise.resolve(null)
  }

  const rawKey = `${allowPrivateNetwork ? 'internal' : 'restricted'}:${url}`
  const existing = rawInflight.get(rawKey)
  if (existing) return existing

  const promise = (async () => {
    const disk = await readDiskCache(url)
    if (disk) {
      logger.debug('image', 'original disk cache hit', { host })
      return disk
    }
    logger.debug('image', 'original network fetch required', { host })
    const fetched = await withNetworkSlot(() => fetchBuffer(url, 0, allowPrivateNetwork))
    if (!fetched) return null
    await writeDiskCache(url, fetched.buffer, fetched.mimeType)
    return fetched
  })()

  rawInflight.set(rawKey, promise)
  // `.then(onFulfilled, onRejected)` keeps the cleanup branch from ever
  // producing an unhandled rejection, while the returned promise stays intact.
  const cleanup = () => { rawInflight.delete(rawKey) }
  void promise.then(cleanup, cleanup)
  return promise
}

/**
 * Return a resized thumbnail for an image URL as base64. Loads are unified
 * through this single entry point with this priority:
 *   1. in-memory LRU cache (keyed by url + size)
 *   2. in-flight dedupe for the same key
 *   3. `loadOriginalImage` (disk cache of original bytes, shared across sizes,
 *      1-day TTL; concurrency-limited network fetch, then persisted to disk)
 */
export function downloadImage(url: string, size: number = DEFAULT_SIZE, allowPrivateNetwork = true): Promise<DownloadImageResult | null> {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return Promise.resolve(null)
    if (!allowPrivateNetwork && isPrivateNetworkUrl(url)) return Promise.resolve(null)
  } catch {
    return Promise.resolve(null)
  }
  size = Math.min(1000, Math.max(32, Math.round(size)))
  const key = cacheKey(url, size)
  logger.debug('image', 'downloadImage start', { url, size, key })

  const cached = lruCache.get(key)
  if (cached) {
    if (Date.now() - cached.fetchedAt < DISK_TTL) {
      logger.debug('image', 'memory cache hit', { url, size })
      touchCache(key, cached)
      return Promise.resolve({ base64: cached.base64, mimeType: cached.mimeType })
    }
    lruCache.delete(key)
  }

  const existing = inflight.get(key)
  if (existing) {
    logger.debug('image', 'joining in-flight request', { url, size })
    return existing
  }

  const promise = (async () => {
    const original = await loadOriginalImage(url, allowPrivateNetwork)
    return original ? processImage(original.buffer, original.mimeType, size) : null
  })()

  inflight.set(key, promise)
  promise.then((result) => {
    inflight.delete(key)
    if (result) {
      touchCache(key, { ...result, fetchedAt: Date.now() })
    }
  }).catch(() => {
    inflight.delete(key)
  })

  return promise
}

/**
 * Fetch the ORIGINAL bytes of a remote image for the zero-disk cover injection
 * path. It deliberately reuses the private `fetchBuffer` (and the shared
 * network slot) so every safety constraint stays in force: 8MB cap, 15s
 * timeout, redirect cap, http/https + Content-Type validation, private-network
 * SSRF guard, alicdn TLS handling, referer spoofing and the optional SOCKS
 * proxy.
 *
 * Unlike `downloadImage` it does NOT call `processImage` (nativeImage.resize +
 * toJPEG would return a lossy thumbnail) and does NOT read or write the
 * userData/image-cache disk cache. The caller gets the untouched bytes so it
 * can construct a `File` in the page context without ever touching disk.
 *
 * Defaults to rejecting private-network URLs (public product images only).
 * `downloadImage` behaviour is intentionally left untouched.
 */
export function fetchImageBuffer(
  url: string,
  allowPrivateNetwork = false
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  let host = ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return Promise.resolve(null)
    if (!allowPrivateNetwork && isPrivateNetworkUrl(url)) return Promise.resolve(null)
    host = parsed.hostname
  } catch {
    return Promise.resolve(null)
  }

  // Host only: never log a full product image URL (they can carry signed tokens).
  logger.debug('image', 'fetchImageBuffer start', { host })
  const key = `${allowPrivateNetwork ? 'internal' : 'restricted'}:${url}`
  const existing = imageBufferInflight.get(key)
  if (existing) return existing

  const promise = withNetworkSlot(() => fetchBuffer(url, 0, allowPrivateNetwork))
  imageBufferInflight.set(key, promise)
  // `.then(onFulfilled, onRejected)` keeps the cleanup branch from ever producing
  // an unhandled rejection, while the returned promise stays intact for callers.
  const cleanup = () => { imageBufferInflight.delete(key) }
  void promise.then(cleanup, cleanup)
  return promise
}

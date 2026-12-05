import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import { app, nativeImage } from 'electron'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const { mockGetSetting } = vi.hoisted(() => ({
  mockGetSetting: vi.fn()
}))

vi.mock('../src/main/settings', () => ({
  getSetting: mockGetSetting
}))

import {
  downloadImage,
  fetchImageBuffer,
  clearImageCache,
  shouldSkipCertificateVerification,
  extForMimeType,
  loadOriginalImage,
  readImageDiskCache,
  writeImageDiskCache,
  IMAGE_DISK_TTL_MS
} from '../src/main/image'

let server: http.Server
let baseUrl: string
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
let tempDir: string

beforeAll(async () => {
  server = http.createServer((req, res) => handler(req, res))
  await new Promise<void>(resolve => server.listen(0, resolve))
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'scs-img-'))
  vi.mocked(app.getPath).mockReturnValue(tempDir)
  mockGetSetting.mockReturnValue(undefined)
  handler = (_req, res) => {
    res.statusCode = 404
    res.end()
  }
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('downloadImage', () => {
  it('downloads an image and returns base64 with mime type', async () => {
    handler = (_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([1, 2, 3]))
    }

    const result = await downloadImage(`${baseUrl}/img.png`)
    expect(result).toEqual({ base64: 'AQID', mimeType: 'image/png' })
  })

  it('defaults the mime type to image/jpeg when absent', async () => {
    handler = (_req, res) => {
      res.statusCode = 200
      res.end(Buffer.from([1]))
    }
    const result = await downloadImage(`${baseUrl}/no-type`)
    expect(result?.mimeType).toBe('image/jpeg')
  })

  it('follows absolute redirects', async () => {
    handler = (req, res) => {
      if (req.url === '/first') {
        res.statusCode = 302
        res.setHeader('Location', `${baseUrl}/second`)
        res.end()
      } else {
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/gif')
        res.end(Buffer.from([9, 9]))
      }
    }

    const result = await downloadImage(`${baseUrl}/first`)
    expect(result).toEqual({ base64: 'CQk=', mimeType: 'image/gif' })
  })

  it('follows relative redirects', async () => {
    handler = (req, res) => {
      if (req.url === '/relative-first') {
        res.statusCode = 302
        res.setHeader('Location', '/relative-second')
        res.end()
      } else {
        res.statusCode = 200
        res.end(Buffer.from([7]))
      }
    }
    expect(await downloadImage(`${baseUrl}/relative-first`)).toEqual({ base64: 'Bw==', mimeType: 'image/jpeg' })
  })

  it('rejects non-web protocols', async () => {
    expect(await downloadImage('file:///etc/passwd')).toBeNull()
    expect(await downloadImage('javascript:alert(1)')).toBeNull()
  })

  it('rejects images larger than the download limit', async () => {
    handler = (_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', String(9 * 1024 * 1024))
      res.end('too large')
    }
    expect(await downloadImage(`${baseUrl}/oversized`)).toBeNull()
  })

  it('resolves null on non-200 responses', async () => {
    expect(await downloadImage(`${baseUrl}/missing`)).toBeNull()
  })

  it('resolves null on request errors', async () => {
    const dead = http.createServer()
    await new Promise<void>(resolve => dead.listen(0, resolve))
    const port = (dead.address() as AddressInfo).port
    await new Promise<void>(resolve => dead.close(() => resolve()))

    expect(await downloadImage(`http://127.0.0.1:${port}/x`)).toBeNull()
  })

  it('resolves null when the server times out', async () => {
    vi.useFakeTimers()
    let requestStarted!: () => void
    const started = new Promise<void>(resolve => { requestStarted = resolve })
    handler = () => {
      // Never respond
      requestStarted()
    }

    const promise = downloadImage(`${baseUrl}/hang`)
    try {
      await started
      await vi.advanceTimersByTimeAsync(15000)
      expect(await promise).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses a SOCKS proxy agent when proxy settings are enabled', async () => {
    mockGetSetting.mockImplementation((key: string) => {
      if (key === 'proxyEnabled') return true
      if (key === 'proxyHost') return '127.0.0.1'
      if (key === 'proxyPort') return 1
      return undefined
    })

    // No SOCKS server is listening on port 1, so the request errors -> null
    expect(await downloadImage(`${baseUrl}/proxy`)).toBeNull()
  })

  it('caches successful downloads by URL and size', async () => {
    let hits = 0
    handler = (_req, res) => {
      hits++
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([1, 2, 3]))
    }

    const first = await downloadImage(`${baseUrl}/cached.png`)
    const second = await downloadImage(`${baseUrl}/cached.png`)

    expect(hits).toBe(1)
    expect(first).toEqual(second)
  })

  it('merges concurrent downloads for the same URL', async () => {
    let hits = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    handler = (_req, res) => {
      hits++
      setTimeout(() => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/png')
        res.end(Buffer.from([1]))
        release()
      }, 10)
    }

    const firstPromise = downloadImage(`${baseUrl}/merged.png`)
    await gate
    const secondPromise = downloadImage(`${baseUrl}/merged.png`)
    const [first, second] = await Promise.all([firstPromise, secondPromise])

    expect(hits).toBe(1)
    expect(first).toEqual(second)
  })

  it('resizes images to the requested size as JPEG', async () => {
    const jpegBuffer = Buffer.from([0xff, 0xd8, 0xff])
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => ({
      isEmpty: () => false,
      resize: vi.fn(() => ({ toJPEG: vi.fn(() => jpegBuffer) }))
    }))

    handler = (_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([9, 9]))
    }

    const result = await downloadImage(`${baseUrl}/resize.png`, 240)

    expect(result).toEqual({ base64: jpegBuffer.toString('base64'), mimeType: 'image/jpeg' })
    const results = vi.mocked(nativeImage.createFromBuffer).mock.results
    const image = results[results.length - 1].value as {
      resize: ReturnType<typeof vi.fn>
    }
    expect(image.resize).toHaveBeenCalledWith({ width: 240 })
  })

  it('persists downloads to disk and reuses them after clearing the memory cache', async () => {
    let hits = 0
    handler = (_req, res) => {
      hits++
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([1, 2, 3]))
    }

    const first = await downloadImage(`${baseUrl}/disk.png`)
    expect(hits).toBe(1)

    clearImageCache() // drop in-memory only; the on-disk file must remain

    const second = await downloadImage(`${baseUrl}/disk.png`)
    expect(hits).toBe(1) // served from disk, no second network request
    expect(first).toEqual(second)
  })

  it('shares the on-disk original across different sizes', async () => {
    let hits = 0
    handler = (_req, res) => {
      hits++
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([1, 2, 3]))
    }

    await downloadImage(`${baseUrl}/shared.png`, 160)
    clearImageCache()
    await downloadImage(`${baseUrl}/shared.png`, 240)

    expect(hits).toBe(1) // same URL downloaded once; second size resized from disk
  })
})

describe('shouldSkipCertificateVerification', () => {
  it('skips verification only for alicdn image hosts', () => {
    expect(shouldSkipCertificateVerification('g.earch.alicdn.com')).toBe(true)
    expect(shouldSkipCertificateVerification('img.alicdn.com')).toBe(true)
    expect(shouldSkipCertificateVerification('alicdn.com')).toBe(true)
    expect(shouldSkipCertificateVerification('G.EARCH.ALICDN.COM')).toBe(true)
  })

  it('keeps full TLS verification for every other host', () => {
    expect(shouldSkipCertificateVerification('example.com')).toBe(false)
    expect(shouldSkipCertificateVerification('discogs.com')).toBe(false)
    expect(shouldSkipCertificateVerification('g.earch.alicdn.com.evil.com')).toBe(false)
    expect(shouldSkipCertificateVerification('fakesalicdn.com')).toBe(false)
  })
})

describe('shared disk cache helpers', () => {
  it('gives bmp a real extension and exposes the shared TTL', () => {
    expect(extForMimeType('image/bmp')).toBe('bmp')
    expect(IMAGE_DISK_TTL_MS).toBe(24 * 60 * 60 * 1000)
  })

  it('round-trips a namespaced attachment key with its mime type', async () => {
    expect(await readImageDiskCache('feishu-attachment:tok')).toBeNull()
    await writeImageDiskCache('feishu-attachment:tok', Buffer.from('BMxx'), 'image/bmp')
    expect(await readImageDiskCache('feishu-attachment:tok'))
      .toEqual({ buffer: Buffer.from('BMxx'), mimeType: 'image/bmp' })
    expect(await readImageDiskCache('https://img.example/cover.jpg')).toBeNull()
  })
})

describe('fetchImageBuffer', () => {
  it('returns untouched original bytes without writing any disk cache', async () => {
    handler = (_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([9, 8, 7, 6, 5]))
    }
    // The local test server is a private-network host, so opt in explicitly.
    const result = await fetchImageBuffer(`${baseUrl}/raw.png`, true)
    expect(result?.mimeType).toBe('image/png')
    expect(result?.buffer).toEqual(Buffer.from([9, 8, 7, 6, 5]))
    // downloadImage would create userData/image-cache; the zero-disk path must not.
    expect(existsSync(join(tempDir, 'image-cache'))).toBe(false)
  })

  it('rejects private-network URLs by default and non-http URLs', async () => {
    expect(await fetchImageBuffer(`${baseUrl}/raw.png`)).toBeNull()
    expect(await fetchImageBuffer('file:///etc/passwd')).toBeNull()
  })
})

describe('loadOriginalImage', () => {
  it('shares one network request between a thumbnail and a concurrent analysis', async () => {
    // An earlier case overrides the global nativeImage mock; restore the
    // "cannot decode" default so processImage returns the raw buffer.
    vi.mocked(nativeImage.createFromBuffer).mockImplementation(() => ({ isEmpty: () => true } as never))
    let hits = 0
    handler = (_req, res) => {
      hits++
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([1, 2, 3]))
    }
    const url = `${baseUrl}/shared.png`
    const [thumbnail, original] = await Promise.all([
      downloadImage(url, 64, true),
      loadOriginalImage(url, true)
    ])
    expect(hits).toBe(1)
    expect(thumbnail).toEqual({ base64: 'AQID', mimeType: 'image/png' })
    expect(original).toEqual({ buffer: Buffer.from([1, 2, 3]), mimeType: 'image/png' })
  })

  it('reuses the on-disk original after the memory cache is cleared', async () => {
    let hits = 0
    handler = (_req, res) => {
      hits++
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([7, 7]))
    }
    const url = `${baseUrl}/disk-original.png`
    await downloadImage(url, 96, true)
    clearImageCache()
    expect(await loadOriginalImage(url, true)).toEqual({ buffer: Buffer.from([7, 7]), mimeType: 'image/png' })
    expect(hits).toBe(1)
  })

  it('keeps restricted and internal requests in separate in-flight slots', async () => {
    let hits = 0
    handler = (_req, res) => {
      hits++
      res.statusCode = 200
      res.setHeader('Content-Type', 'image/png')
      res.end(Buffer.from([4, 5]))
    }
    const internal = await loadOriginalImage(`${baseUrl}/internal.png`, true)
    expect(await loadOriginalImage(`${baseUrl}/internal.png`, false)).toBeNull()
    expect(internal?.buffer).toEqual(Buffer.from([4, 5]))
    expect(hits).toBe(1)
    expect(await loadOriginalImage('not-a-url')).toBeNull()
  })
})

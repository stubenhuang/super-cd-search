import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { app, nativeImage } from 'electron'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const { mockLoadAttachmentImage } = vi.hoisted(() => ({ mockLoadAttachmentImage: vi.fn() }))
vi.mock('../src/main/feishu/attachment-image', () => ({ loadAttachmentImage: mockLoadAttachmentImage }))

import {
  attachmentDiskKey,
  loadAttachmentThumbnail,
  normalizeAttachmentSize,
  resetAttachmentThumbnailCache
} from '../src/main/feishu/attachment-thumbnail'
import { extForMimeType, resetImageDiskCacheState } from '../src/main/image'

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const BMP = Buffer.from('BMxxxx')

let tempDir: string
let cacheDir: string

function keyedFile(token: string, ext: string): string {
  return join(cacheDir, `${createHash('sha1').update(attachmentDiskKey(token)).digest('hex')}.${ext}`)
}

function downloaded(buffer: Buffer = JPEG, mimeType = 'image/jpeg') {
  mockLoadAttachmentImage.mockResolvedValue({ buffer, mimeType })
}

beforeEach(() => {
  vi.clearAllMocks()
  tempDir = mkdtempSync(join(tmpdir(), 'scs-thumb-'))
  cacheDir = join(tempDir, 'image-cache')
  vi.mocked(app.getPath).mockReturnValue(tempDir)
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue({
    isEmpty: () => true,
    resize: vi.fn(() => ({ toJPEG: vi.fn(() => Buffer.alloc(0)) }))
  } as never)
  resetAttachmentThumbnailCache()
  resetImageDiskCacheState()
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('normalizeAttachmentSize', () => {
  it('clamps and defaults malformed payloads', () => {
    expect(normalizeAttachmentSize(64)).toBe(64)
    expect(normalizeAttachmentSize(320.6)).toBe(321)
    expect(normalizeAttachmentSize(undefined)).toBe(160)
    expect(normalizeAttachmentSize('999')).toBe(160)
    expect(normalizeAttachmentSize(1)).toBe(32)
    expect(normalizeAttachmentSize(99999)).toBe(1000)
  })
})

describe('loadAttachmentThumbnail', () => {
  it('downloads once, writes one namespaced disk file and returns a thumbnail', async () => {
    downloaded()
    const result = await loadAttachmentThumbnail('tok_1', 64)
    expect(mockLoadAttachmentImage).toHaveBeenCalledTimes(1)
    expect(result?.mimeType).toBe('image/jpeg')
    expect(existsSync(keyedFile('tok_1', 'jpg'))).toBe(true)
    expect(readFileSync(keyedFile('tok_1', 'jpg'))).toEqual(JPEG)
  })

  it('rejects invalid tokens before any download', async () => {
    expect(await loadAttachmentThumbnail('../evil', 64)).toBeNull()
    expect(mockLoadAttachmentImage).not.toHaveBeenCalled()
  })

  it('serves subsequent loads from memory', async () => {
    downloaded()
    const first = await loadAttachmentThumbnail('tok_1', 64)
    const second = await loadAttachmentThumbnail('tok_1', 64)
    expect(second).toEqual(first)
    expect(mockLoadAttachmentImage).toHaveBeenCalledTimes(1)
  })

  it('shares one disk file across sizes and resizes on a disk hit', async () => {
    downloaded(PNG, 'image/png')
    const resize = vi.fn(() => ({ toJPEG: vi.fn(() => Buffer.from('SMALL')) }))
    vi.mocked(nativeImage.createFromBuffer).mockReturnValue({ isEmpty: () => false, resize } as never)
    const a = await loadAttachmentThumbnail('tok_1', 64)
    const b = await loadAttachmentThumbnail('tok_1', 320)
    expect(mockLoadAttachmentImage).toHaveBeenCalledTimes(1)
    expect(resize).toHaveBeenCalledWith({ width: 64 })
    expect(resize).toHaveBeenCalledWith({ width: 320 })
    expect(a?.mimeType).toBe('image/jpeg')
    expect(b?.base64).toBe(Buffer.from('SMALL').toString('base64'))
    // Memory evicted -> disk hit, no new download.
    resetAttachmentThumbnailCache()
    await loadAttachmentThumbnail('tok_1', 64)
    expect(mockLoadAttachmentImage).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent requests for the same token and size', async () => {
    let resolve!: (value: { buffer: Buffer; mimeType: string }) => void
    mockLoadAttachmentImage.mockReturnValue(new Promise(r => { resolve = r }))
    const a = loadAttachmentThumbnail('tok_1', 64)
    const b = loadAttachmentThumbnail('tok_1', 64)
    await vi.waitFor(() => expect(mockLoadAttachmentImage).toHaveBeenCalledTimes(1))
    resolve({ buffer: JPEG, mimeType: 'image/jpeg' })
    expect(await a).toEqual(await b)
  })

  it('sniffs the MIME of legacy .bin files so <img> can render them', async () => {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(keyedFile('tok_1', 'bin'), PNG)
    const result = await loadAttachmentThumbnail('tok_1', 64)
    expect(result?.mimeType).toBe('image/png')
    expect(mockLoadAttachmentImage).not.toHaveBeenCalled()
  })

  it('stores bmp attachments with a real extension', async () => {
    expect(extForMimeType('image/bmp')).toBe('bmp')
    downloaded(BMP, 'image/bmp')
    const result = await loadAttachmentThumbnail('tok_bmp', 64)
    expect(result?.mimeType).toBe('image/bmp')
    expect(existsSync(keyedFile('tok_bmp', 'bmp'))).toBe(true)
  })

  it('re-downloads after the 24h disk TTL', async () => {
    downloaded()
    await loadAttachmentThumbnail('tok_1', 64)
    const old = (Date.now() - 25 * 60 * 60 * 1000) / 1000
    utimesSync(keyedFile('tok_1', 'jpg'), old, old)
    resetAttachmentThumbnailCache()
    await loadAttachmentThumbnail('tok_1', 64)
    expect(mockLoadAttachmentImage).toHaveBeenCalledTimes(2)
  })

  it('keeps attachment and URL keys in the same shared quota', async () => {
    downloaded()
    await loadAttachmentThumbnail('tok_1', 64)
    for (let i = 0; i < 1001; i++) writeFileSync(join(cacheDir, `url-${i}.jpg`), JPEG)
    resetImageDiskCacheState()
    await loadAttachmentThumbnail('tok_2', 64)
    await vi.waitFor(() => expect(readdirSync(cacheDir).length).toBeLessThanOrEqual(1000))
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nativeImage } from 'electron'
import type { FeishuSettings } from '../src/shared/types'
import { FEISHU_FIELD_TYPE_ATTACHMENT, FEISHU_FIELD_TYPE_TEXT } from '../src/shared/feishu'

const { mockLoadOriginalImage, mockUploadMedia } = vi.hoisted(() => ({
  mockLoadOriginalImage: vi.fn(),
  mockUploadMedia: vi.fn()
}))

// The real image module imports electron; mock it so this file stays a pure
// unit test of the upload orchestration.
vi.mock('../src/main/image/index', () => ({
  loadOriginalImage: mockLoadOriginalImage,
  extForMimeType: (mimeType: string) => mimeType.includes('png') ? 'png' : 'jpg'
}))

vi.mock('../src/main/feishu/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/feishu/client')>()
  return { ...actual, uploadMedia: mockUploadMedia }
})

import { FeishuClientError } from '../src/main/feishu/client'
import {
  applyImageDecision,
  createImageSyncContext,
  decideImageValue,
  decideLocalImageValue,
  resetFeishuMediaState
} from '../src/main/feishu/media'

const SETTINGS: FeishuSettings = {
  enabled: true,
  appId: 'cli_a1',
  appSecret: 'secret',
  appToken: 'appTOKEN',
  tableId: 'tblXYZ'
}

const COVER = 'https://img.example/a.jpg'
const JPEG_BYTES = 'fake-jpeg-bytes'
const SQUARED_JPEG = Buffer.from('squared-jpeg-bytes')

/** `vi.resetAllMocks()` clears setup.ts's electron stubs; opt in per test. */
function stubSquareCover(): void {
  vi.mocked(nativeImage.createFromBuffer).mockReturnValue({
    isEmpty: () => false,
    getSize: () => ({ width: 600, height: 300 }),
    toBitmap: () => Buffer.alloc(600 * 300 * 4, 0xff)
  } as unknown as ReturnType<typeof nativeImage.createFromBuffer>)
  vi.mocked(nativeImage.createFromBitmap).mockReturnValue({
    toJPEG: () => SQUARED_JPEG
  } as unknown as ReturnType<typeof nativeImage.createFromBitmap>)
}

beforeEach(() => {
  vi.resetAllMocks()
  resetFeishuMediaState()
  mockLoadOriginalImage.mockResolvedValue({
    buffer: Buffer.from(JPEG_BYTES),
    mimeType: 'image/jpeg'
  })
  mockUploadMedia.mockResolvedValue('boxcnTOKEN')
})

describe('applyImageDecision', () => {
  it('is pure and leaves the input untouched', () => {
    const fields = { 编号: 'X-1', coverUrl: COVER }
    expect(applyImageDecision(fields, 'coverUrl', { action: 'keep-url' }))
      .toEqual({ 编号: 'X-1', coverUrl: COVER })
    expect(fields.coverUrl).toBe(COVER)
  })

  it('replaces the column with a file_token list', () => {
    expect(applyImageDecision({ 编号: 'X-1', coverUrl: COVER }, 'coverUrl', {
      action: 'write-attachment', value: [{ file_token: 'tok' }]
    })).toEqual({ 编号: 'X-1', coverUrl: [{ file_token: 'tok' }] })
  })

  it('omits the column entirely', () => {
    expect(applyImageDecision({ 编号: 'X-1', coverUrl: COVER }, 'coverUrl', { action: 'omit' }))
      .toEqual({ 编号: 'X-1' })
  })
})

describe('createImageSyncContext', () => {
  it('defaults to a bounded upload budget', () => {
    const ctx = createImageSyncContext(SETTINGS)
    expect(ctx.settings).toBe(SETTINGS)
    expect(ctx.uploads).toBe(0)
    expect(ctx.maxUploads).toBeGreaterThan(0)
  })
})

describe('decideImageValue', () => {
  it('keeps the URL and downloads nothing while the column is still text', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    const decision = await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_TEXT)
    expect(decision).toEqual({ action: 'keep-url' })
    expect(mockLoadOriginalImage).not.toHaveBeenCalled()
    expect(mockUploadMedia).not.toHaveBeenCalled()
  })

  it('keeps the URL when the field type is unknown', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, COVER, 'coverUrl', undefined)).toEqual({ action: 'keep-url' })
  })

  it('always uploads when the column is an attachment (no toggle any more)', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    expect(mockUploadMedia).toHaveBeenCalledTimes(1)
  })

  it('skips an empty URL', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, '   ', 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'omit' })
    expect(mockLoadOriginalImage).not.toHaveBeenCalled()
  })

  it('loads the private-network-safe original and uploads it to the Bitable app', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    const decision = await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)

    expect(decision).toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    expect(mockLoadOriginalImage).toHaveBeenCalledWith(COVER, false)
    expect(ctx.uploads).toBe(1)

    const [settings, params] = mockUploadMedia.mock.calls[0] as unknown as [
      FeishuSettings,
      { fileName: string; bytes: Buffer; mimeType: string; parentNode: string; extra: string }
    ]
    expect(settings).toBe(SETTINGS)
    expect(params.fileName).toMatch(/^cover_[0-9a-f]{16}\.jpg$/)
    // No electron stub in this case: squaring fails and 入库 falls back to the
    // original bytes instead of dropping the cover.
    expect(Buffer.from(params.bytes).toString()).toBe(JPEG_BYTES)
    expect(params.mimeType).toBe('image/jpeg')
    expect(params.parentNode).toBe('appTOKEN')
    expect(params.extra).toBe(JSON.stringify({ drive_route_token: 'appTOKEN' }))
  })

  it('uploads the squared 1:1 JPEG when the cover can be decoded', async () => {
    stubSquareCover()
    const ctx = createImageSyncContext(SETTINGS)
    const decision = await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)

    expect(decision).toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    const params = mockUploadMedia.mock.calls[0][1] as {
      fileName: string; bytes: Buffer; mimeType: string
    }
    expect(params.bytes.toString()).toBe(SQUARED_JPEG.toString())
    expect(params.mimeType).toBe('image/jpeg')
    expect(params.fileName).toMatch(/^cover_[0-9a-f]{16}\.jpg$/)
    expect(nativeImage.createFromBitmap).toHaveBeenCalledWith(expect.any(Buffer), {
      width: 600, height: 600
    })
  })

  it('never throws when the cover download returns nothing', async () => {
    mockLoadOriginalImage.mockResolvedValue(null)
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'omit' })
    expect(mockUploadMedia).not.toHaveBeenCalled()
  })

  it('never throws when the download rejects', async () => {
    mockLoadOriginalImage.mockRejectedValue(new Error('ECONNRESET'))
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'omit' })
    expect(mockUploadMedia).not.toHaveBeenCalled()
  })

  it('never throws when the upload fails with a non-retryable error', async () => {
    mockUploadMedia.mockRejectedValue(new Error('403 forbidden'))
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'omit' })
    expect(mockUploadMedia).toHaveBeenCalledTimes(1)
  })

  it('retries the 1061045 concurrent-upload error', async () => {
    mockUploadMedia
      .mockRejectedValueOnce(new FeishuClientError('busy', 'api', { apiCode: 1061045 }))
      .mockRejectedValueOnce(new FeishuClientError('busy', 'api', { apiCode: 1061045 }))
      .mockResolvedValueOnce('boxcnRETRY')
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnRETRY' }] })
    expect(mockUploadMedia).toHaveBeenCalledTimes(3)
  })

  it('shares one file_token across repeated URLs and tables', async () => {
    stubSquareCover()
    const ctx = createImageSyncContext(SETTINGS)
    const first = await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)
    const second = await decideImageValue(ctx, COVER, 'cover_image', FEISHU_FIELD_TYPE_ATTACHMENT)

    expect(first).toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    expect(second).toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    expect(mockLoadOriginalImage).toHaveBeenCalledTimes(1)
    expect(nativeImage.createFromBuffer).toHaveBeenCalledTimes(1)
    expect(mockUploadMedia).toHaveBeenCalledTimes(1)
    expect(ctx.uploads).toBe(1)
  })

  it('stops uploading after the per-batch cap', async () => {
    const ctx = createImageSyncContext(SETTINGS, 1)
    const first = await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)
    const second = await decideImageValue(ctx, 'https://img.example/b.jpg', 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)

    expect(first.action).toBe('write-attachment')
    expect(second).toEqual({ action: 'omit' })
    expect(mockUploadMedia).toHaveBeenCalledTimes(1)
  })

  it('falls back to the original bytes and extension when decoding fails', async () => {
    mockLoadOriginalImage.mockResolvedValue({
      buffer: Buffer.from('png-bytes'),
      mimeType: 'image/png'
    })
    const ctx = createImageSyncContext(SETTINGS)
    await decideImageValue(ctx, COVER, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)
    const params = mockUploadMedia.mock.calls[0][1] as { fileName: string; mimeType: string; bytes: Buffer }
    expect(params.fileName).toMatch(/\.png$/)
    expect(params.mimeType).toBe('image/png')
    expect(params.bytes.toString()).toBe('png-bytes')
  })
})

describe('decideLocalImageValue', () => {
  const local = {
    fileName: 'cover.png',
    mimeType: 'image/png',
    bytes: Buffer.from('local-bytes')
  }

  it('uploads session bytes straight to an attachment column when squaring fails', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    const decision = await decideLocalImageValue(ctx, local, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)
    expect(decision).toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    expect(mockLoadOriginalImage).not.toHaveBeenCalled()
    const params = mockUploadMedia.mock.calls[0][1] as {
      fileName: string; mimeType: string; bytes: Buffer
    }
    expect(params.fileName).toBe('cover.png')
    expect(params.mimeType).toBe('image/png')
    expect(params.bytes.toString()).toBe('local-bytes')
    expect(ctx.uploads).toBe(1)
  })

  it('squares a local image and keeps the file name in sync with the JPEG bytes', async () => {
    stubSquareCover()
    const ctx = createImageSyncContext(SETTINGS)
    const decision = await decideLocalImageValue(ctx, local, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)
    expect(decision).toEqual({ action: 'write-attachment', value: [{ file_token: 'boxcnTOKEN' }] })
    const params = mockUploadMedia.mock.calls[0][1] as {
      fileName: string; mimeType: string; bytes: Buffer
    }
    expect(params.fileName).toBe('cover.jpg')
    expect(params.mimeType).toBe('image/jpeg')
    expect(params.bytes.toString()).toBe(SQUARED_JPEG.toString())
  })

  it('keeps a jpg name unchanged after squaring', async () => {
    stubSquareCover()
    const ctx = createImageSyncContext(SETTINGS)
    await decideLocalImageValue(ctx, { ...local, fileName: 'cover.jpg', mimeType: 'image/jpeg' }, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT)
    const params = mockUploadMedia.mock.calls[0][1] as { fileName: string; mimeType: string }
    expect(params.fileName).toBe('cover.jpg')
    expect(params.mimeType).toBe('image/jpeg')
  })

  it('omits a local image when the column is still text (there is no URL fallback)', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideLocalImageValue(ctx, local, 'coverUrl', FEISHU_FIELD_TYPE_TEXT))
      .toEqual({ action: 'omit' })
    expect(mockUploadMedia).not.toHaveBeenCalled()
  })

  it('omits when there is no image or the upload returns no token', async () => {
    const ctx = createImageSyncContext(SETTINGS)
    expect(await decideLocalImageValue(ctx, null, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'omit' })
    mockUploadMedia.mockResolvedValueOnce('')
    expect(await decideLocalImageValue(ctx, local, 'coverUrl', FEISHU_FIELD_TYPE_ATTACHMENT))
      .toEqual({ action: 'omit' })
  })
})

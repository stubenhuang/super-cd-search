import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { FeishuSettings } from '../src/shared/types'
import { deleteSetting, setSetting } from '../src/main/settings'
import { downloadMedia, FeishuClientError, resetFeishuClientState } from '../src/main/feishu/client'
import {
  loadAttachmentImage,
  resetAttachmentImageCache
} from '../src/main/feishu/attachment-image'

const CONFIG: FeishuSettings = {
  enabled: true,
  appId: 'cli_a1',
  appSecret: 'secret',
  appToken: 'appTOKEN',
  tableId: 'tblXYZ'
}

/** Minimal JPEG magic + payload; enough for the sniffing guard. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

let fetchMock: ReturnType<typeof vi.fn>
let mediaReply: () => Response

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  mediaReply = () => new Response(new Uint8Array(JPEG), {
    status: 200,
    headers: { 'Content-Type': 'image/jpeg' }
  })
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return json({ code: 0, tenant_access_token: 'tnt-token', expire: 7200 })
    }
    if (url.includes('/drive/v1/medias/')) return mediaReply()
    throw new Error(`unexpected request: ${url}`)
  })
  resetFeishuClientState()
  resetAttachmentImageCache()
  deleteSetting('feishu')
})

afterEach(() => {
  vi.unstubAllGlobals()
  deleteSetting('feishu')
  resetFeishuClientState()
  resetAttachmentImageCache()
})

describe('downloadMedia', () => {
  it('downloads one attachment and passes the bitable route token', async () => {
    const result = await downloadMedia(CONFIG, 'tok_1')
    expect(result.bytes.equals(JPEG)).toBe(true)
    expect(result.mimeType).toBe('image/jpeg')
    const url = fetchMock.mock.calls.find(([path]) =>
      String(path).includes('/drive/v1/medias/'))?.[0] as string
    expect(url).toContain('/drive/v1/medias/tok_1/download')
    expect(decodeURIComponent(url)).toContain('"drive_route_token":"appTOKEN"')
  })

  it('sniffs PNG bytes when the response has no usable content type', async () => {
    mediaReply = () => new Response(new Uint8Array(PNG), { status: 200 })
    const result = await downloadMedia(CONFIG, 'tok_2')
    expect(result.mimeType).toBe('image/png')
  })

  it('rejects a JSON error body and malformed tokens', async () => {
    mediaReply = () => json({ code: 999, msg: 'not an image' })
    await expect(downloadMedia(CONFIG, 'tok_3')).rejects.toBeInstanceOf(FeishuClientError)
    await expect(downloadMedia(CONFIG, '../evil')).rejects.toBeInstanceOf(FeishuClientError)
    await expect(downloadMedia(CONFIG, '')).rejects.toBeInstanceOf(FeishuClientError)
  })
})

describe('loadAttachmentImage', () => {
  it('returns null when Feishu is not configured', async () => {
    expect(await loadAttachmentImage('tok_1')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('caches downloads so the whole listing does not refetch one cover', async () => {
    setSetting('feishu', CONFIG)
    const first = await loadAttachmentImage('tok_1')
    expect(first?.buffer.equals(JPEG)).toBe(true)
    const callsAfterFirst = fetchMock.mock.calls.length
    const second = await loadAttachmentImage('tok_1')
    expect(second?.buffer.equals(JPEG)).toBe(true)
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst)
  })

  it('degrades to null on a failed download and on invalid tokens', async () => {
    setSetting('feishu', CONFIG)
    mediaReply = () => new Response('forbidden', { status: 403 })
    expect(await loadAttachmentImage('tok_bad')).toBeNull()
    expect(await loadAttachmentImage('../evil')).toBeNull()
  })
})

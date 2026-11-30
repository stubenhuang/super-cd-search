import { describe, it, expect } from 'vitest'
import { LOCAL_IMAGE_MAX_BYTES } from '../src/renderer/src/localImage'
import {
  classifyImageInput,
  dataUrlByteLength,
  draftFromDataUrl,
  imageInputFileName,
  isBitmapMimeType,
  pickFirstImageFile,
  resolveImageMimeType,
  withMimeHeader,
  type ImageItemLike,
  type ImageTransferLike
} from '../src/renderer/src/imageInput'

const PNG_DATA_URL = 'data:image/png;base64,aGVsbG8='

function fakeFile(name: string, type: string, size = 1024): File {
  return { name, type, size } as unknown as File
}

function transfer(items: ImageItemLike[], files: File[] = []): ImageTransferLike {
  return { items, files }
}

describe('mime detection', () => {
  it('accepts bitmaps but never SVG or non-images', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/gif']) {
      expect(isBitmapMimeType(mime)).toBe(true)
    }
    for (const mime of ['image/svg+xml', 'image/svg', 'text/plain', '', 'application/pdf']) {
      expect(isBitmapMimeType(mime)).toBe(false)
    }
  })

  it('prefers the file type and falls back to the extension', () => {
    expect(resolveImageMimeType({ type: 'image/PNG', name: 'x.tiff' })).toBe('image/png')
    expect(resolveImageMimeType({ type: '', name: 'cover.JPG' })).toBe('image/jpeg')
    expect(resolveImageMimeType({ type: '', name: 'scan.tiff' })).toBe('image/tiff')
    expect(resolveImageMimeType({ type: '', name: 'unknown.xyz' })).toBe('')
  })
})

describe('pickFirstImageFile', () => {
  const png = fakeFile('image.png', 'image/png')
  const second = fakeFile('second.jpeg', 'image/jpeg')

  it('skips text/html and returns the first bitmap item', () => {
    const data = transfer([
      { kind: 'string', type: 'text/html', getAsFile: () => null },
      { kind: 'file', type: 'image/png', getAsFile: () => png },
      { kind: 'file', type: 'image/jpeg', getAsFile: () => second }
    ])
    expect(pickFirstImageFile(data)).toBe(png)
  })

  it('ignores extra images so a mixed clipboard only contributes one', () => {
    const data = transfer([
      { kind: 'file', type: 'image/png', getAsFile: () => png },
      { kind: 'file', type: 'image/jpeg', getAsFile: () => second }
    ])
    expect(pickFirstImageFile(data)).toBe(png)
  })

  it('falls back to files when items are unusable', () => {
    expect(pickFirstImageFile(transfer(
      [{ kind: 'string', type: 'image/png', getAsFile: () => png }],
      [fakeFile('note.txt', 'text/plain'), png]
    ))).toBe(png)
  })

  it('keeps looking when getAsFile returns null', () => {
    const data = transfer([
      { kind: 'file', type: 'image/png', getAsFile: () => null },
      { kind: 'file', type: 'image/jpeg', getAsFile: () => second }
    ])
    expect(pickFirstImageFile(data)).toBe(second)
  })

  it('returns null for text, SVG, empty and missing payloads', () => {
    expect(pickFirstImageFile(transfer([{ kind: 'string', type: 'text/plain' }]))).toBeNull()
    expect(pickFirstImageFile(transfer([{ kind: 'file', type: 'image/svg+xml', getAsFile: () => png }]))).toBeNull()
    expect(pickFirstImageFile(transfer([]))).toBeNull()
    expect(pickFirstImageFile(null)).toBeNull()
    expect(pickFirstImageFile(undefined)).toBeNull()
  })
})

describe('classifyImageInput', () => {
  it('keeps whitelist bytes untouched', () => {
    for (const mime of ['image/jpeg', 'image/png', 'image/webp']) {
      expect(classifyImageInput({ type: mime, size: 1024 })).toEqual({ mimeType: mime, convert: false })
    }
  })

  it('marks other bitmaps for PNG conversion', () => {
    expect(classifyImageInput({ type: 'image/tiff', size: 2048 })).toEqual({ mimeType: 'image/tiff', convert: true })
    expect(classifyImageInput({ name: 'scan.tif', size: 2048 })).toEqual({ mimeType: 'image/tiff', convert: true })
  })

  it('rejects non-images, empty and oversized inputs', () => {
    expect(classifyImageInput({ type: 'image/svg+xml', size: 10 })).toBe('unsupported')
    expect(classifyImageInput({ type: 'text/plain', size: 10 })).toBe('unsupported')
    expect(classifyImageInput({ type: 'image/png', size: 0 })).toBe('empty')
    expect(classifyImageInput({ type: 'image/png' })).toBe('empty')
    expect(classifyImageInput({ type: 'image/png', size: Number.NaN })).toBe('empty')
    expect(classifyImageInput({ type: 'image/png', size: LOCAL_IMAGE_MAX_BYTES + 1 })).toBe('tooLarge')
  })
})

describe('data URL helpers', () => {
  it('measures base64 payload bytes', () => {
    expect(dataUrlByteLength(PNG_DATA_URL)).toBe(5)
    expect(dataUrlByteLength('data:image/png;base64,YQ==')).toBe(1)
    expect(dataUrlByteLength('data:image/png;base64,\n aGVs\nbG8= ')).toBe(5)
  })

  it('rejects malformed data URLs', () => {
    expect(dataUrlByteLength('https://img/a.png')).toBeNull()
    expect(dataUrlByteLength('data:image/png,aGVsbG8=')).toBeNull()
    expect(dataUrlByteLength('data:image/png;base64,')).toBeNull()
    expect(dataUrlByteLength('data:image/png;base64,***')).toBeNull()
  })

  it('rewrites a FileReader header with the resolved MIME', () => {
    expect(withMimeHeader('data:;base64,aGVsbG8=', 'image/jpeg')).toBe('data:image/jpeg;base64,aGVsbG8=')
    expect(withMimeHeader('not-a-data-url', 'image/png')).toBe('not-a-data-url')
  })
})

describe('image input filenames', () => {
  const now = new Date(2026, 10, 30, 23, 20, 15)

  it('keeps the picked filename and gives paste/clipboard a stable one', () => {
    expect(imageInputFileName('file', 'image/png', now, 'cover.PNG')).toBe('cover.PNG')
    expect(imageInputFileName('paste', 'image/png', now)).toBe('pasted-20261130-232015.png')
    expect(imageInputFileName('clipboard', 'image/png', now)).toBe('clipboard-20261130-232015.png')
    expect(imageInputFileName('paste', 'image/jpeg', now)).toBe('pasted-20261130-232015.jpg')
  })

  it('renames dropped/converted files to their real extension', () => {
    expect(imageInputFileName('drop', 'image/png', now, 'scan.tiff')).toBe('scan.png')
    expect(imageInputFileName('drop', 'image/webp', now, 'photo.webp')).toBe('photo.webp')
    expect(imageInputFileName('paste', 'image/png', now, '')).toBe('pasted-20261130-232015.png')
  })
})

describe('draftFromDataUrl', () => {
  const now = new Date(2026, 10, 30, 23, 20, 15)

  it('wraps a valid data URL as the same draft the file picker produces', () => {
    expect(draftFromDataUrl(PNG_DATA_URL, 'paste', now)).toEqual({
      ok: true,
      draft: {
        fileName: 'pasted-20261130-232015.png',
        mimeType: 'image/png',
        dataUrl: PNG_DATA_URL
      }
    })
  })

  it('rechecks the size after conversion and rejects malformed payloads', () => {
    const oversized = `data:image/png;base64,${'A'.repeat(Math.ceil((LOCAL_IMAGE_MAX_BYTES + 16) / 3) * 4)}`
    expect(draftFromDataUrl(oversized, 'clipboard', now)).toEqual({ ok: false, error: 'tooLarge' })
    expect(draftFromDataUrl('https://img/a.png', 'clipboard', now)).toEqual({ ok: false, error: 'readFailed' })
    expect(draftFromDataUrl('data:image/png;base64,', 'clipboard', now)).toEqual({ ok: false, error: 'readFailed' })
  })
})

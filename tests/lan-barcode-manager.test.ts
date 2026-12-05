import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BrowserWindow } from 'electron'
import { MAX_SEARCH_INPUT_CATALOGS } from '../src/shared/search'

const { mockResolveBarcodeCatalogCached, mockNormalizeBarcode, mockIsBatchQueryRunning } = vi.hoisted(() => ({
  mockResolveBarcodeCatalogCached: vi.fn(),
  mockNormalizeBarcode: vi.fn((barcode: string) => barcode),
  mockIsBatchQueryRunning: vi.fn(() => false)
}))

vi.mock('../src/main/barcode/resolver', () => ({
  resolveBarcodeCatalogCached: mockResolveBarcodeCatalogCached
}))

vi.mock('../src/main/queries/discogs', () => ({
  normalizeDiscogsBarcode: mockNormalizeBarcode
}))

vi.mock('../src/main/orchestrator', () => ({
  isBatchQueryRunning: mockIsBatchQueryRunning
}))

import {
  applyLanServer,
  handleLanBarcodeLookup,
  handleLanBarcodeSelection,
  setLanSearchAvailability,
  setLanSearchCatalogCount
} from '../src/main/lan'
import { setSetting } from '../src/main/settings'
import { closeLanAfterTest, mockDesktopWindow, resetLanSettings } from './helpers/lan'

beforeEach(() => {
  vi.clearAllMocks()
  mockIsBatchQueryRunning.mockReturnValue(false)
  mockNormalizeBarcode.mockImplementation((barcode: string) => barcode)
  resetLanSettings()
  setSetting('lanEnabled', true)
  setSetting('lanHost', '127.0.0.1')
  vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([])
})

afterEach(async () => {
  await closeLanAfterTest()
})

describe('handleLanBarcodeLookup', () => {
  it('rejects the request when the desktop search controls are unavailable', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])

    expect(await handleLanBarcodeLookup('4988006812345')).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('搜索')
    })
    expect(mockResolveBarcodeCatalogCached).not.toHaveBeenCalled()
  })

  it(`rejects phone scans when the desktop input already has ${MAX_SEARCH_INPUT_CATALOGS} numbers`, async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)
    setLanSearchCatalogCount(MAX_SEARCH_INPUT_CATALOGS)

    expect(await handleLanBarcodeLookup('4988006812345')).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining(String(MAX_SEARCH_INPUT_CATALOGS))
    })
    expect(mockResolveBarcodeCatalogCached).not.toHaveBeenCalled()
  })

  it('still accepts phone scans just below the catalog limit', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)
    setLanSearchCatalogCount(MAX_SEARCH_INPUT_CATALOGS - 1)
    mockResolveBarcodeCatalogCached.mockResolvedValue({
      status: 'found',
      candidate: {
        catalogNumber: 'TOCP-53001',
        title: 'Artist - Album',
        source: 'kojima',
        confidence: 'high'
      },
      attemptedSources: ['discogs', 'kojima']
    })

    expect(await handleLanBarcodeLookup('4988006812345')).toMatchObject({ status: 'added' })
    expect(send).toHaveBeenCalledWith('lan:catalog-added', {
      catalogNumber: 'TOCP-53001',
      title: 'Artist - Album'
    })
  })

  it('adds a high-confidence resolved catalog number and stops the chain', async () => {
    await applyLanServer()
    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    setLanSearchAvailability(true)
    mockResolveBarcodeCatalogCached.mockResolvedValue({
      status: 'found',
      candidate: {
        catalogNumber: 'TOCP-53001',
        title: 'Artist - Album',
        source: 'kojima',
        confidence: 'high'
      },
      attemptedSources: ['discogs', 'kojima']
    })

    const response = await handleLanBarcodeLookup('4988006812345')
    expect(response).toEqual({
      status: 'added',
      barcode: '4988006812345',
      catalogNumber: 'TOCP-53001',
      title: 'Artist - Album',
      source: 'kojima'
    })
    expect(send).toHaveBeenCalledWith('lan:catalog-added', {
      catalogNumber: 'TOCP-53001',
      title: 'Artist - Album'
    })
  })

  it('returns low-confidence candidates for the phone to choose from', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)
    mockResolveBarcodeCatalogCached.mockResolvedValue({
      status: 'candidates',
      candidates: [
        { catalogNumber: 'WPCS-11100', title: 'Luminosa', source: 'kojima', confidence: 'low' },
        { catalogNumber: 'WPCS-11100', title: 'Luminosa', source: 'cdjapan', confidence: 'low' }
      ],
      attemptedSources: ['discogs', 'kojima', 'cdjapan']
    })

    const response = await handleLanBarcodeLookup('4943674029365')
    expect(response.status).toBe('candidates')
    expect(response.candidates).toHaveLength(2)

    const send = vi.fn()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow(send) as never])
    const selected = await handleLanBarcodeSelection('4943674029365', 'WPCS-11100')
    expect(selected).toMatchObject({ status: 'added', catalogNumber: 'WPCS-11100', source: 'kojima' })
    expect(send).toHaveBeenCalledWith('lan:catalog-added', {
      catalogNumber: 'WPCS-11100',
      title: 'Luminosa'
    })
  })

  it('rejects a stale or forged candidate selection', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)

    const response = await handleLanBarcodeSelection('4943674029365', 'WRONG-1')
    expect(response).toMatchObject({ status: 'error', message: expect.stringContaining('过期') })
  })

  it('maps no_token and not_found resolutions to phone-facing responses', async () => {
    await applyLanServer()
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([mockDesktopWindow() as never])
    setLanSearchAvailability(true)

    mockResolveBarcodeCatalogCached.mockResolvedValue({ status: 'no_token', attemptedSources: ['discogs', 'kojima'] })
    expect(await handleLanBarcodeLookup('4988006812345')).toMatchObject({
      status: 'no_token',
      message: expect.stringContaining('Token')
    })

    mockResolveBarcodeCatalogCached.mockResolvedValue({ status: 'not_found', attemptedSources: ['discogs', 'kojima'] })
    expect(await handleLanBarcodeLookup('4988006812345')).toMatchObject({
      status: 'not_found',
      message: expect.stringContaining('未找到')
    })
  })
})

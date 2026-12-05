import { describe, it, expect, vi, beforeEach } from 'vitest'
import { registeredHandler } from './helpers/ipc'
import { ipcMain } from 'electron'

const { mockGetSettings, mockGetSetting, mockSetSetting, mockUpdateSettings, mockDeleteSetting } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  mockGetSetting: vi.fn(),
  mockSetSetting: vi.fn(),
  mockUpdateSettings: vi.fn(),
  mockDeleteSetting: vi.fn()
}))

const { mockExecuteBatchQuery, mockCancelBatchQuery } = vi.hoisted(() => ({
  mockExecuteBatchQuery: vi.fn(),
  mockCancelBatchQuery: vi.fn()
}))

const { mockDownloadImage } = vi.hoisted(() => ({
  mockDownloadImage: vi.fn()
}))

const { mockGetUsdToDisplayRate } = vi.hoisted(() => ({
  mockGetUsdToDisplayRate: vi.fn()
}))

const { mockEnrichDetails, mockCancelEnrichment, mockIsEnrichmentRunning } = vi.hoisted(() => ({
  mockEnrichDetails: vi.fn(),
  mockCancelEnrichment: vi.fn(),
  mockIsEnrichmentRunning: vi.fn()
}))

const { mockExportSettingsBackup, mockImportSettingsBackup } = vi.hoisted(() => ({
  mockExportSettingsBackup: vi.fn(),
  mockImportSettingsBackup: vi.fn()
}))

const { mockLogFromRenderer } = vi.hoisted(() => ({
  mockLogFromRenderer: vi.fn()
}))

const { mockSyncToFeishu, mockTestFeishu } = vi.hoisted(() => ({
  mockSyncToFeishu: vi.fn(),
  mockTestFeishu: vi.fn()
}))

const { mockBroadcastToWindows } = vi.hoisted(() => ({ mockBroadcastToWindows: vi.fn() }))
vi.mock('../src/main/window-broadcast', () => ({ broadcastToWindows: mockBroadcastToWindows }))

vi.mock('../src/main/feishu/sync', () => ({
  syncToFeishu: mockSyncToFeishu,
  testFeishu: mockTestFeishu
}))

const { mockGetLanStatus, mockGetLanCandidates, mockApplyLanServer, mockRegenerateLanToken, mockSetLanSearchAvailability, mockSetLanSearchCatalogCount, mockSetLanSearchState } = vi.hoisted(() => ({
  mockGetLanStatus: vi.fn(),
  mockGetLanCandidates: vi.fn(),
  mockApplyLanServer: vi.fn(),
  mockRegenerateLanToken: vi.fn(),
  mockSetLanSearchAvailability: vi.fn(),
  mockSetLanSearchCatalogCount: vi.fn(),
  mockSetLanSearchState: vi.fn()
}))

vi.mock('../src/main/settings', async () => {
  // The real key list is the single source of truth: a hard-coded copy here
  // drifts silently whenever a setting is added (it already had, twice).
  const actual = await vi.importActual<typeof import('../src/main/settings')>('../src/main/settings')
  return {
    ...actual,
    getSettings: mockGetSettings,
    getSetting: mockGetSetting,
    setSetting: mockSetSetting,
    updateSettings: mockUpdateSettings,
    deleteSetting: mockDeleteSetting
  }
})

vi.mock('../src/main/settings/backup', () => ({
  exportSettingsBackup: mockExportSettingsBackup,
  importSettingsBackup: mockImportSettingsBackup
}))

vi.mock('../src/main/orchestrator', () => ({
  executeBatchQuery: mockExecuteBatchQuery,
  cancelBatchQuery: mockCancelBatchQuery
}))

vi.mock('../src/main/image', () => ({
  downloadImage: mockDownloadImage
}))

const { mockAnalyzeCoverClarity, mockGetOriginalCover } = vi.hoisted(() => ({
  mockAnalyzeCoverClarity: vi.fn(),
  mockGetOriginalCover: vi.fn()
}))

vi.mock('../src/main/image/clarity', () => ({
  analyzeCoverClarity: mockAnalyzeCoverClarity,
  getOriginalCover: mockGetOriginalCover
}))

vi.mock('../src/main/currency', () => ({
  getUsdToDisplayRate: mockGetUsdToDisplayRate
}))

vi.mock('../src/main/llm/enrich', () => ({
  enrichDetails: mockEnrichDetails,
  cancelEnrichment: mockCancelEnrichment,
  isEnrichmentRunning: mockIsEnrichmentRunning
}))

vi.mock('../src/main/lan', () => ({
  applyLanServer: mockApplyLanServer,
  getLanServerStatus: mockGetLanStatus,
  listLanCandidates: mockGetLanCandidates,
  regenerateLanToken: mockRegenerateLanToken,
  setLanSearchAvailability: mockSetLanSearchAvailability,
  setLanSearchCatalogCount: mockSetLanSearchCatalogCount,
  setLanSearchState: mockSetLanSearchState
}))

vi.mock('../src/main/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  },
  logFromRenderer: mockLogFromRenderer
}))

import { registerSettingsIpc } from '../src/main/ipc/settings'
import { registerOrchestratorIpc } from '../src/main/ipc/orchestrator'
import { registerImageIpc } from '../src/main/ipc/image'
import { registerCoverClarityIpc } from '../src/main/ipc/cover-clarity'
import { registerCurrencyIpc } from '../src/main/ipc/currency'
import { registerEnrichmentIpc } from '../src/main/ipc/enrich'
import { registerLoggingIpc } from '../src/main/ipc/log'
import { registerLanIpc } from '../src/main/ipc/lan'
import { registerFeishuIpc } from '../src/main/ipc/feishu'

const handler = (channel: string) => registeredHandler(ipcMain, channel)

function onHandler(channel: string) {
  const call = vi.mocked(ipcMain.on).mock.calls.find(([ch]) => ch === channel)
  if (!call) throw new Error(`No listener registered for ${channel}`)
  return call[1]
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('registerSettingsIpc', () => {
  it('registers settings handlers', async () => {
    mockGetSettings.mockReturnValue({ discogsToken: 't' })
    mockGetSetting.mockReturnValue('x')

    registerSettingsIpc()

    expect(await handler('getSettings')()).toEqual({ discogsToken: 't' })
    expect(await handler('getSetting')(null, 'discogsToken')).toBe('x')

    await handler('setSetting')(null, 'discogsToken', 'abc')
    expect(mockSetSetting).toHaveBeenCalledWith('discogsToken', 'abc')

    await handler('updateSettings')(null, { discogsToken: 'new', autoSmartGenerate: true })
    expect(mockUpdateSettings).toHaveBeenCalledWith({ discogsToken: 'new', autoSmartGenerate: true })

    await handler('deleteSetting')(null, 'discogsToken')
    expect(mockDeleteSetting).toHaveBeenCalledWith('discogsToken')

    expect(() => handler('getSetting')(null, 'lanToken')).toThrow('Invalid settings key')
    expect(() => handler('updateSettings')(null, { lanToken: 'secret' })).toThrow('Invalid settings key')
  })

  it('registers the settings backup handlers', async () => {
    mockExportSettingsBackup.mockResolvedValue({ status: 'ok', filePath: '/tmp/backup.scdset' })
    mockImportSettingsBackup.mockResolvedValue({ status: 'ok', filePath: '/tmp/backup.scdset', importedKeys: ['discogsToken', 'llm'] })

    registerSettingsIpc()

    expect(await handler('settings:export-backup')(null, 'password-123')).toEqual({ status: 'ok', filePath: '/tmp/backup.scdset' })
    expect(mockExportSettingsBackup).toHaveBeenCalledWith('password-123')

    expect(await handler('settings:import-backup')(null, 'password-123')).toEqual({ status: 'ok', filePath: '/tmp/backup.scdset', importedKeys: ['discogsToken', 'llm'] })
    expect(mockImportSettingsBackup).toHaveBeenCalledWith('password-123')
  })

  it('rejects invalid backup passwords and surfaces dialog cancellation', async () => {
    mockExportSettingsBackup.mockResolvedValue({ status: 'cancelled' })
    mockImportSettingsBackup.mockResolvedValue({ status: 'cancelled' })

    registerSettingsIpc()

    expect(await handler('settings:export-backup')(null, '')).toEqual({ status: 'error', errorCode: 'weak_password', message: 'invalid password' })
    expect(await handler('settings:import-backup')(null, 123)).toEqual({ status: 'error', errorCode: 'weak_password', message: 'invalid password' })
    expect(mockExportSettingsBackup).not.toHaveBeenCalled()
    expect(mockImportSettingsBackup).not.toHaveBeenCalled()

    expect(await handler('settings:export-backup')(null, 'password-123')).toEqual({ status: 'cancelled' })
    expect(await handler('settings:import-backup')(null, 'password-123')).toEqual({ status: 'cancelled' })
  })

  it('reads and records 品相 history through dedicated channels', async () => {
    mockGetSetting.mockReturnValue([{ value: '全新', at: 1 }])
    registerSettingsIpc()

    expect(await handler('condition:history:get')(null)).toEqual([{ value: '全新', at: 1 }])
    const next = await handler('condition:history:record')(null, '  九成新  ')
    expect(next[0].value).toBe('九成新')
    expect(mockSetSetting).toHaveBeenCalledWith('conditionHistory', next)
    // Blank values never create a history entry or a settings write.
    expect(await handler('condition:history:record')(null, '   ')).toEqual([{ value: '全新', at: 1 }])
    expect(mockSetSetting).toHaveBeenCalledTimes(1)
  })
})

describe('registerLanIpc', () => {
  it('registers the LAN status, candidate and lifecycle handlers', async () => {
    mockGetLanStatus.mockReturnValue({ state: 'disabled', enabled: false, host: '', port: 8787 })
    mockGetLanCandidates.mockReturnValue([{ address: '192.168.1.5', interfaceName: 'en0' }])
    mockApplyLanServer.mockResolvedValue({ state: 'running', enabled: true, host: '192.168.1.5', port: 8787, url: 'http://192.168.1.5:8787/?token=x' })
    mockRegenerateLanToken.mockResolvedValue({ state: 'running', enabled: true, host: '192.168.1.5', port: 8787, url: 'http://192.168.1.5:8787/?token=y' })

    registerLanIpc()

    expect(await handler('lan:getStatus')()).toEqual({ state: 'disabled', enabled: false, host: '', port: 8787 })
    expect(await handler('lan:getCandidates')()).toEqual([{ address: '192.168.1.5', interfaceName: 'en0' }])
    expect(await handler('lan:apply')()).toMatchObject({ state: 'running' })
    expect(await handler('lan:regenerateToken')()).toMatchObject({ url: 'http://192.168.1.5:8787/?token=y' })

    await handler('lan:setAvailability')(null, true)
    expect(mockSetLanSearchAvailability).toHaveBeenCalledWith(true)
    await handler('lan:setAvailability')(null, false)
    expect(mockSetLanSearchAvailability).toHaveBeenCalledWith(false)

    await handler('lan:setCatalogCount')(null, 10)
    expect(mockSetLanSearchCatalogCount).toHaveBeenCalledWith(10)

    await handler('lan:setSearchState')(null, { phase: 'searching', input: 'TOCP-1' })
    expect(mockSetLanSearchState).toHaveBeenCalledWith({ phase: 'searching', input: 'TOCP-1' })
  })
})

describe('registerOrchestratorIpc', () => {
  it('registers orchestrator handlers', async () => {
    mockExecuteBatchQuery.mockResolvedValue([{ catalogNumber: 'X-1', results: [] }])
    mockCancelBatchQuery.mockReturnValue(undefined)

    registerOrchestratorIpc()

    expect(await handler('executeBatchQuery')(null, ['X-1'], ['discogs'])).toEqual([
      { catalogNumber: 'X-1', results: [] }
    ])
    expect(mockExecuteBatchQuery).toHaveBeenCalledWith(['X-1'], ['discogs'])

    await handler('cancelBatchQuery')()
    expect(mockCancelBatchQuery).toHaveBeenCalled()
  })
})

describe('registerImageIpc', () => {
  it('registers the fetchImage handler', async () => {
    mockDownloadImage.mockResolvedValue({ base64: 'x', mimeType: 'image/png' })

    registerImageIpc()

    expect(await handler('fetchImage')(null, 'https://example.com/a.png')).toEqual({
      base64: 'x',
      mimeType: 'image/png'
    })
    expect(mockDownloadImage).toHaveBeenCalledWith('https://example.com/a.png', undefined, false)
    expect(await handler('fetchImage')(null, 'http://127.0.0.1/private.png')).toBeNull()
  })
})

describe('registerCoverClarityIpc', () => {
  beforeEach(() => {
    mockAnalyzeCoverClarity.mockResolvedValue({ status: 'ok', level: 'clear', width: 800, height: 800 })
    mockGetOriginalCover.mockResolvedValue({ base64: 'AQID', mimeType: 'image/png' })
  })

  it('forwards a public cover URL to the local clarity analysis', async () => {
    registerCoverClarityIpc()
    expect(await handler('image:clarity')(null, 'https://example.com/a.png')).toEqual({
      status: 'ok', level: 'clear', width: 800, height: 800
    })
    expect(mockAnalyzeCoverClarity).toHaveBeenCalledWith('https://example.com/a.png', false)
  })

  it('returns the untouched original bytes for the preview', async () => {
    registerCoverClarityIpc()
    expect(await handler('image:original')(null, 'https://example.com/a.png')).toEqual({
      base64: 'AQID', mimeType: 'image/png'
    })
    expect(mockGetOriginalCover).toHaveBeenCalledWith('https://example.com/a.png', false)
  })

  it('rejects private, non-http and non-string URLs on both channels', async () => {
    registerCoverClarityIpc()
    for (const url of ['http://127.0.0.1/private.png', 'file:///etc/passwd', 42]) {
      expect(await handler('image:clarity')(null, url)).toBeNull()
      expect(await handler('image:original')(null, url)).toBeNull()
    }
    expect(mockAnalyzeCoverClarity).not.toHaveBeenCalled()
    expect(mockGetOriginalCover).not.toHaveBeenCalled()
  })
})

describe('registerCurrencyIpc', () => {
  it('registers the getUsdToDisplayRate handler', async () => {
    mockGetUsdToDisplayRate.mockResolvedValue(7.2)

    registerCurrencyIpc()

    expect(await handler('getUsdToDisplayRate')(null, 'CNY')).toBe(7.2)
    expect(mockGetUsdToDisplayRate).toHaveBeenCalledWith('CNY')
  })
})

describe('registerEnrichmentIpc', () => {
  it('registers the detail:enrich handler', async () => {
    const enriched = {
      status: 'partial',
      llmConfigured: true,
      usedCache: false,
      details: { label: 'L', format: 'CD', country: null, released: null, genre: null },
      missingFields: ['country', 'released', 'genre'],
      analyzedPlatforms: ['tower'],
      attemptedPlatforms: ['tower'],
      skippedPlatforms: []
    }
    mockEnrichDetails.mockResolvedValue(enriched)

    registerEnrichmentIpc()

    expect(await handler('detail:enrich')(null, 'X-1', [], undefined)).toEqual(enriched)
    expect(mockEnrichDetails).toHaveBeenCalledWith('X-1', [], undefined)

    await handler('detail:enrich-cancel')()
    expect(mockCancelEnrichment).toHaveBeenCalled()
  })
})

describe('registerLoggingIpc', () => {
  it('forwards renderer:log messages to the logger', () => {
    registerLoggingIpc()

    onHandler('renderer:log')(null, 'debug', 'app.search', 'search started', { catalogNumber: 'X-1' })
    expect(mockLogFromRenderer).toHaveBeenCalledWith('debug', 'app.search', 'search started', { catalogNumber: 'X-1' })

    onHandler('renderer:log')(null, 'info', 'app.search', 'no meta')
    expect(mockLogFromRenderer).toHaveBeenCalledWith('info', 'app.search', 'no meta', undefined)
  })
})

describe('registerFeishuIpc', () => {
  it('queues sync payloads in the background and acknowledges immediately', async () => {
    const outcome = { status: 'ok', created: 1, updated: 0, failed: 0 }
    mockSyncToFeishu.mockResolvedValue(outcome)
    registerFeishuIpc()

    const payload = { rows: [{ catalogNumber: 'X-1', results: [] }] }
    const ack = await handler('feishu:sync')(null, payload)
    expect(ack).toMatchObject({ taskId: expect.any(String) })
    await vi.waitFor(() => {
      expect(mockSyncToFeishu).toHaveBeenCalledWith(payload, expect.any(Function))
    })
  })

  it('skips malformed sync payloads without reaching the sync layer', async () => {
    registerFeishuIpc()
    expect(await handler('feishu:sync')(null, null)).toMatchObject({ taskId: expect.any(String) })
    expect(mockSyncToFeishu).not.toHaveBeenCalled()
  })

  it('retries a stored task with its original payload', async () => {
    mockSyncToFeishu.mockResolvedValue({ status: 'ok', created: 0, updated: 1, failed: 0 })
    registerFeishuIpc()
    const payload = { rows: [{ catalogNumber: 'X-2', results: [] }] }
    const { taskId } = await handler('feishu:sync')(null, payload)
    await vi.waitFor(() => expect(mockSyncToFeishu).toHaveBeenCalledTimes(1))

    const retryAck = await handler('feishu:retry')(null, taskId)
    expect(retryAck).toMatchObject({ taskId: expect.any(String) })
    await vi.waitFor(() => expect(mockSyncToFeishu).toHaveBeenCalledTimes(2))
    expect(mockSyncToFeishu).toHaveBeenLastCalledWith(payload, expect.any(Function))
  })

  it('invalidates the archive cache once per successful terminal frame', async () => {
    mockSyncToFeishu.mockImplementationOnce(async (_payload, onProgress) => {
      onProgress('done', 100) // running frame, not a terminal result
      return { status: 'ok', created: 1, updated: 0, failed: 0 }
    })
    registerFeishuIpc()
    await handler('feishu:sync')(null, { rows: [{ catalogNumber: 'X-3', results: [] }] })
    await vi.waitFor(() => expect(mockBroadcastToWindows).toHaveBeenCalledWith(
      'listing:archive-invalidated', expect.objectContaining({ reason: 'write' })
    ))
    expect(mockBroadcastToWindows.mock.calls.filter(call => call[0] === 'listing:archive-invalidated')).toHaveLength(1)
  })

  it('does not invalidate the archive cache on failed or skipped syncs', async () => {
    mockSyncToFeishu.mockResolvedValue({ status: 'skipped', created: 0, updated: 0, failed: 0 })
    registerFeishuIpc()
    await handler('feishu:sync')(null, { rows: [{ catalogNumber: 'X-4', results: [] }] })
    await vi.waitFor(() => expect(mockSyncToFeishu).toHaveBeenCalledTimes(1))
    expect(mockBroadcastToWindows.mock.calls.filter(call => call[0] === 'listing:archive-invalidated')).toHaveLength(0)
  })

  it('never rejects from the connection probe', async () => {
    mockTestFeishu.mockResolvedValue({ ok: true, message: '连接成功' })
    registerFeishuIpc()
    expect(await handler('feishu:test')(null, { appId: 'id' })).toEqual({ ok: true, message: '连接成功' })

    mockTestFeishu.mockRejectedValue(new Error('boom'))
    expect(await handler('feishu:test')(null, { appId: 'id' })).toEqual({ ok: false, message: 'boom' })
  })

  it('degrades the single-row lookup when Feishu is not configured', async () => {
    registerFeishuIpc()
    expect(await handler('feishu:record')(null, 'X-1')).toEqual({ exists: false })
    expect(await handler('feishu:record')(null, '')).toEqual({ exists: false })
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { contextBridge, ipcRenderer } from 'electron'

type ElectronApi = Record<string, (...args: never[]) => unknown>

let api: ElectronApi

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

async function loadPreload(): Promise<ElectronApi> {
  await import('../src/preload/index')
  const calls = vi.mocked(contextBridge.exposeInMainWorld).mock.calls
  return calls[0][1] as ElectronApi
}

describe('preload API', () => {
  it('exposes electronAPI on the main world', async () => {
    api = await loadPreload()
    expect(vi.mocked(contextBridge.exposeInMainWorld).mock.calls[0][0]).toBe('electronAPI')
    expect(api).toBeDefined()
  })

  it('forwards renderer logs with a safe level', async () => {
    api = await loadPreload()
    api.log('debug', 'app.search', 'search started', { catalogNumber: 'X-1' })
    api.log('bogus', 'app.search', 'falls back to info')

    expect(ipcRenderer.send).toHaveBeenCalledWith('renderer:log', 'debug', 'app.search', 'search started', { catalogNumber: 'X-1' })
    expect(ipcRenderer.send).toHaveBeenCalledWith('renderer:log', 'info', 'app.search', 'falls back to info', undefined)
  })

  it('only subscribes on whitelisted channels', async () => {
    api = await loadPreload()
    const fn = vi.fn()
    api.receive('query:progress', fn)
    api.receive('listing:cover-progress', fn)
    api.receive('listing:archive-invalidated', fn)
    api.receive('updater:state', fn)
    api.receive('listing:tabs', fn)
    api.receive('feishu:progress', fn)
    api.receive('taobao:risk', fn)
    api.receive('taobao:list:close-view', fn)
    // Removed with detail enrichment and the standard/deep mode flows.
    api.receive('detail:enrich-progress', fn)
    api.receive('danger', fn)
    expect(ipcRenderer.on).toHaveBeenCalledTimes(8)
    expect(ipcRenderer.on).toHaveBeenCalledWith('query:progress', expect.any(Function))
    expect(ipcRenderer.on).toHaveBeenCalledWith('taobao:risk', expect.any(Function))
    expect(ipcRenderer.on).toHaveBeenCalledWith('taobao:list:close-view', expect.any(Function))
    expect(vi.mocked(ipcRenderer.on).mock.calls.map(([channel]) => channel))
      .not.toContain('detail:enrich-progress')
  })

  it('subscribes to archive invalidation frames and forwards the new signatures', async () => {
    api = await loadPreload()
    api.receive('listing:archive-invalidated', vi.fn())
    expect(ipcRenderer.on).toHaveBeenCalledWith('listing:archive-invalidated', expect.any(Function))

    vi.mocked(ipcRenderer.invoke).mockResolvedValue({ status: 'ok', items: [] })
    await api.listListingArchive(true)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('listing:archive', { force: true })
    await api.listListingArchive()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('listing:archive', { force: false })
    await api.fetchListingCoverAttachment('tok_1', 64)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('listing:cover-attachment', 'tok_1', 64)
    await api.getListingArchiveDetail('A-1', true)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('listing:archive-detail', {
      catalogNumber: 'A-1', force: true
    })
  })

  it('forwards settings calls to ipcRenderer.invoke', async () => {
    api = await loadPreload()
    vi.mocked(ipcRenderer.invoke).mockResolvedValue('token')

    await api.getSettings()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('getSettings')

    await api.getSetting('discogsToken')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('getSetting', 'discogsToken')

    await api.setSetting('discogsToken', 'abc')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('setSetting', 'discogsToken', 'abc')

    await api.exportSettingsBackup('password-123')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('settings:export-backup', 'password-123')

    await api.importSettingsBackup('password-123')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('settings:import-backup', 'password-123')
  })

  it('forwards the taobao login-state clear to its own IPC channel', async () => {
    api = await loadPreload()
    vi.mocked(ipcRenderer.invoke).mockResolvedValue('ok')

    expect(await api.clearTaobaoLoginState()).toBe('ok')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:login:clear')
  })

  it('forwards query, image and external calls', async () => {
    api = await loadPreload()
    vi.mocked(ipcRenderer.invoke).mockResolvedValue([])

    await api.getUsdToDisplayRate('CNY')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('getUsdToDisplayRate', 'CNY')

    await api.executeBatchQuery(['X-1'], ['discogs', 'ebay', 'smartSearch'])
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('executeBatchQuery', ['X-1'], ['discogs', 'ebay', 'smartSearch'])

    // Detail enrichment and its cancel channel are gone from the API surface.
    expect(api.enrichDetails).toBeUndefined()
    expect(api.cancelEnrichDetails).toBeUndefined()

    await api.cancelBatchQuery()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('cancelBatchQuery')

    await api.openExternal('https://example.com')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('openExternal', 'https://example.com')

    await api.fetchImage('https://example.com/a.png')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('fetchImage', 'https://example.com/a.png', undefined)

    await api.fetchImage('https://example.com/a.png', 240)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('fetchImage', 'https://example.com/a.png', 240)

    await api.getImageResolution('https://example.com/a.png')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('image:resolution', 'https://example.com/a.png')

    await api.fetchOriginalImage('https://example.com/a.png')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('image:original', 'https://example.com/a.png')

    await api.readClipboardImage()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('clipboard:read-image')
  })

  it('forwards Feishu sync and connection-test calls', async () => {
    api = await loadPreload()
    vi.mocked(ipcRenderer.invoke).mockResolvedValue({ status: 'skipped' })

    const payload = { rows: [{ catalogNumber: 'X-1', results: [] }] }
    await api.syncFeishu(payload)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('feishu:sync', payload)

    const config = { enabled: true, appId: 'id', appSecret: 'sec', appToken: 'app', tableId: 'tbl' }
    await api.testFeishu(config)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('feishu:test', config)

    vi.mocked(ipcRenderer.invoke).mockResolvedValue({ exists: false })
    await api.getFeishuRecord('X-1')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('feishu:record', 'X-1')
  })

  it('forwards Taobao risk-dialog bounds, cancellation and state calls', async () => {
    api = await loadPreload()
    vi.mocked(ipcRenderer.invoke).mockResolvedValue(true)

    const bounds = { x: 10, y: 20, width: 640, height: 480 }
    await api.setTaobaoRiskBounds(bounds)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:risk:bounds', bounds)

    await api.setTaobaoRiskBounds(null)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:risk:bounds', null)

    await api.cancelTaobaoRisk()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:risk:cancel', undefined)

    await api.cancelTaobaoRisk('timeout')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:risk:cancel', 'timeout')

    await api.getTaobaoRiskState()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:risk:state')
  })

  it('forwards Taobao list-view show, back and hide calls', async () => {
    api = await loadPreload()
    vi.mocked(ipcRenderer.invoke).mockResolvedValue(true)

    const bounds = { x: 10, y: 20, width: 640, height: 480 }
    await api.showTaobaoListPage('SICP-6480', bounds)
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:list:show', 'SICP-6480', bounds)

    await api.backTaobaoListPage('SICP-6480')
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:list:back', 'SICP-6480')

    await api.hideTaobaoListPage()
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('taobao:list:hide')
  })

})

import { contextBridge, ipcRenderer } from 'electron'
import type {
  Settings,
  BatchQueryResult,
  ThrottleStatus,
  Platform,
  DisplayCurrency,
  LanCandidate,
  LanServerStatus,
  LanSearchState,
  SettingsTransferResult
} from '../shared/types'
import type { UpdateState } from '../shared/updater'
import type { FeishuRecordSnapshot, FeishuSyncAck, FeishuSyncPayload, FeishuTestResult } from '../shared/feishu'
import type { ClipboardImageResult } from '../shared/image'
import type { ImageResolution } from '../shared/image-resolution'
import type { FeishuSettings, ListingAccount } from '../shared/types'
import type {
  ListingArchiveResult,
  ListingDetailResult,
  ListingBrowserState,
  ListingCoverContext,
  ListingViewBounds,
  ListingNavigateAction,
  ListingActionResult
} from '../shared/listing'
import { TAOBAO_RISK_CHANNEL, type TaobaoRiskEvent, type TaobaoViewBounds } from '../shared/taobao-search'

const validSendChannels = ['toMain', 'renderer:log'] as const
const validReceiveChannels = [
  'fromMain',
  'query:progress',
  'lan:catalog-added',
  'lan:input-changed',
  'lan:search-requested',
  'updater:state',
  'listing:tabs',
  'listing:cover-progress',
  'listing:archive-invalidated',
  'feishu:progress',
  TAOBAO_RISK_CHANNEL
] as const

const validLogLevels = new Set(['debug', 'info', 'warn', 'error'])

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  setTitleBarOverlay: (overlay: { color?: string; symbolColor?: string; height?: number }): Promise<boolean> =>
    ipcRenderer.invoke('window:setTitleBarOverlay', overlay),
  send: (channel: string, data: unknown) => {
    if (validSendChannels.includes(channel as typeof validSendChannels[number])) {
      ipcRenderer.send(channel, data)
    }
  },
  receive: (channel: string, func: (...args: unknown[]) => void) => {
    if (validReceiveChannels.includes(channel as typeof validReceiveChannels[number])) {
      const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => func(...args)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    }
    return () => {}
  },
  log: (level: string, tag: string, message: string, meta?: Record<string, unknown>) => {
    const safeLevel = validLogLevels.has(level) ? level : 'info'
    ipcRenderer.send('renderer:log', safeLevel, tag, message, meta)
  },
  getSettings: (): Promise<Settings> => ipcRenderer.invoke('getSettings'),
  getConditionHistory: (): Promise<Array<{ value: string; at: number }>> =>
    ipcRenderer.invoke('condition:history:get'),
  recordCondition: (value: string): Promise<Array<{ value: string; at: number }>> =>
    ipcRenderer.invoke('condition:history:record', value),
  getSetting: <K extends keyof Settings>(key: K): Promise<Settings[K] | undefined> =>
    ipcRenderer.invoke('getSetting', key),
  setSetting: <K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> =>
    ipcRenderer.invoke('setSetting', key, value),
  updateSettings: (values: Partial<Settings>): Promise<void> =>
    ipcRenderer.invoke('updateSettings', values),
  deleteSetting: <K extends keyof Settings>(key: K): Promise<void> =>
    ipcRenderer.invoke('deleteSetting', key),
  clearSearchCache: (): Promise<void> => ipcRenderer.invoke('clearSearchCache'),
  exportSettingsBackup: (password: string): Promise<SettingsTransferResult> =>
    ipcRenderer.invoke('settings:export-backup', password),
  importSettingsBackup: (password: string): Promise<SettingsTransferResult> =>
    ipcRenderer.invoke('settings:import-backup', password),
  getThrottleStatus: (): Promise<ThrottleStatus> => ipcRenderer.invoke('getThrottleStatus'),
  getUsdToDisplayRate: (target: DisplayCurrency): Promise<number> =>
    ipcRenderer.invoke('getUsdToDisplayRate', target),
  executeBatchQuery: (catalogNumbers: string[], platforms?: Platform[]): Promise<BatchQueryResult[]> =>
    ipcRenderer.invoke('executeBatchQuery', catalogNumbers, platforms),
  cancelBatchQuery: (): Promise<void> =>
    ipcRenderer.invoke('cancelBatchQuery'),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('openExternal', url),
  fetchImage: (url: string, size?: number): Promise<{ base64: string; mimeType: string } | null> =>
    ipcRenderer.invoke('fetchImage', url, size),
  /** Original pixel dimensions of one cover URL, read from the original bytes. */
  getImageResolution: (url: string): Promise<ImageResolution | null> =>
    ipcRenderer.invoke('image:resolution', url),
  /** Untouched original bytes for the zoomable cover preview (data URL payload). */
  fetchOriginalImage: (url: string): Promise<{ base64: string; mimeType: string } | null> =>
    ipcRenderer.invoke('image:original', url),
  /** Read the OS clipboard as a PNG; never exposes the clipboard object itself. */
  readClipboardImage: (): Promise<ClipboardImageResult> =>
    ipcRenderer.invoke('clipboard:read-image'),
  getLanStatus: (): Promise<LanServerStatus> =>
    ipcRenderer.invoke('lan:getStatus'),
  getLanCandidates: (): Promise<LanCandidate[]> =>
    ipcRenderer.invoke('lan:getCandidates'),
  applyLanServer: (): Promise<LanServerStatus> =>
    ipcRenderer.invoke('lan:apply'),
  regenerateLanToken: (): Promise<LanServerStatus> =>
    ipcRenderer.invoke('lan:regenerateToken'),
  setLanSearchAvailability: (available: boolean): Promise<void> =>
    ipcRenderer.invoke('lan:setAvailability', available),
  setLanSearchCatalogCount: (count: number): Promise<void> =>
    ipcRenderer.invoke('lan:setCatalogCount', count),
  setLanSearchState: (state: LanSearchState): Promise<void> =>
    ipcRenderer.invoke('lan:setSearchState', state),
  /** Queue a background 入库 task; the outcome arrives on the feishu:progress channel. */
  syncFeishu: (payload: FeishuSyncPayload): Promise<FeishuSyncAck> =>
    ipcRenderer.invoke('feishu:sync', payload),
  retryFeishuSync: (taskId: string): Promise<FeishuSyncAck> =>
    ipcRenderer.invoke('feishu:retry', taskId),
  getFeishuRecord: (catalogNumber: string): Promise<FeishuRecordSnapshot> =>
    ipcRenderer.invoke('feishu:record', catalogNumber),
  testFeishu: (settings: FeishuSettings): Promise<FeishuTestResult> =>
    ipcRenderer.invoke('feishu:test', settings),
  getUpdateState: (): Promise<UpdateState> =>
    ipcRenderer.invoke('updater:getState'),
  checkForUpdates: (): Promise<UpdateState> =>
    ipcRenderer.invoke('updater:check'),
  downloadUpdate: (): Promise<UpdateState> =>
    ipcRenderer.invoke('updater:download'),
  installUpdate: (): Promise<boolean> =>
    ipcRenderer.invoke('updater:install'),
  listListingArchive: (force?: boolean): Promise<ListingArchiveResult> =>
    ipcRenderer.invoke('listing:archive', { force: force === true }),
  getListingArchiveDetail: (catalogNumber: string, force?: boolean): Promise<ListingDetailResult> =>
    ipcRenderer.invoke('listing:archive-detail', { catalogNumber, force: force === true }),
  setListingListed: (
    catalogNumber: string,
    listed: boolean,
    recordId?: string | null
  ): Promise<ListingActionResult> =>
    ipcRenderer.invoke('listing:set-listed', catalogNumber, listed, recordId ?? undefined),
  getListingAccounts: (): Promise<ListingAccount[]> =>
    ipcRenderer.invoke('listing:accounts'),
  setListingAccounts: (accounts: ListingAccount[]): Promise<ListingAccount[]> =>
    ipcRenderer.invoke('listing:set-accounts', accounts),
  clearListingSession: (accountId: string): Promise<boolean> =>
    ipcRenderer.invoke('listing:clear-session', accountId),
  /** Tell the main process which product's cover should fill a captured file chooser. */
  setListingCoverContext: (context: ListingCoverContext | null): Promise<boolean> =>
    ipcRenderer.invoke('listing:set-cover-context', context),
  /** Resized bytes of a Feishu attachment cover (locally uploaded images have no URL). */
  fetchListingCoverAttachment: (token: string, size?: number): Promise<{ base64: string; mimeType: string } | null> =>
    ipcRenderer.invoke('listing:cover-attachment', token, size),
  openListingBrowser: (accountId: string, url?: string): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:open', accountId, url),
  closeListingBrowser: (): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:close'),
  getListingBrowserState: (): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:state'),
  setListingBounds: (bounds: ListingViewBounds): Promise<boolean> =>
    ipcRenderer.invoke('listing:bounds', bounds),
  /** Hide the native view while a renderer overlay (账号管理) is open. */
  setListingOverlayOpen: (open: boolean): Promise<boolean> =>
    ipcRenderer.invoke('listing:overlay', open),
  newListingTab: (accountId: string, url?: string): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:new-tab', accountId, url),
  activateListingTab: (tabId: string): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:activate-tab', tabId),
  closeListingTab: (tabId: string): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:close-tab', tabId),
  navigateListing: (action: ListingNavigateAction, value?: string): Promise<ListingBrowserState> =>
    ipcRenderer.invoke('listing:navigate', action, value),
  setTaobaoRiskBounds: (bounds: TaobaoViewBounds | null): Promise<boolean> =>
    ipcRenderer.invoke('taobao:risk:bounds', bounds),
  cancelTaobaoRisk: (reason?: 'cancel' | 'timeout'): Promise<boolean> =>
    ipcRenderer.invoke('taobao:risk:cancel', reason),
  getTaobaoRiskState: (): Promise<TaobaoRiskEvent> =>
    ipcRenderer.invoke('taobao:risk:state')
})

import type {
  QueryResult,
  Platform,
  CDDetails,
  Settings,
  ThrottleStatus,
  BatchQueryProgress,
  BatchQueryResult,
  DisplayCurrency,
  LanCandidate,
  LanServerStatus,
  LanCatalogAddedEvent,
  LanSearchPhase,
  LanSearchState,
  BarcodeProvider,
  SettingsTransferResult,
  FeishuSettings,
  ListingAccount,
  ListingPlatform
} from '../../shared/types'
import type {
  ListingArchiveResult,
  ListingDetailResult,
  ArchivedListingSummary,
  ArchivedListing,
  ListingBrowserState,
  ListingCoverContext,
  ListingTabView,
  ListingViewBounds,
  ListingNavigateAction,
  ListingActionResult
} from '../../shared/listing'
import type { UpdateState } from '../../shared/updater'
import type { ImageResolution } from '../../shared/image-resolution'
import type { ClipboardImageResult } from '../../shared/image'
import type {
  FeishuManualFields,
  FeishuRecordSnapshot,
  FeishuSyncAck,
  FeishuSyncPayload,
  FeishuSyncProgress,
  FeishuSyncResult,
  FeishuTestResult
} from '../../shared/feishu'
import type { TaobaoRiskEvent, TaobaoViewBounds } from '../../shared/taobao-search'

export type {
  UpdateState,
  QueryResult,
  Platform,
  CDDetails,
  Settings,
  ThrottleStatus,
  BatchQueryResult,
  DisplayCurrency,
  LanCandidate,
  LanServerStatus,
  LanCatalogAddedEvent,
  LanSearchPhase,
  LanSearchState,
  BarcodeProvider,
  SettingsTransferResult,
  ClipboardImageResult,
  FeishuSettings,
  FeishuSyncPayload,
  FeishuSyncResult,
  FeishuSyncAck,
  FeishuSyncProgress,
  FeishuTestResult,
  FeishuManualFields,
  FeishuRecordSnapshot,
  ListingAccount,
  ListingPlatform,
  ListingArchiveResult,
  ListingDetailResult,
  ArchivedListingSummary,
  ArchivedListing,
  ListingBrowserState,
  ListingCoverContext,
  ListingTabView,
  ListingViewBounds,
  ListingNavigateAction,
  ListingActionResult,
  TaobaoRiskEvent,
  TaobaoViewBounds
}

// Extended progress type for received messages (includes event)
export interface BatchQueryProgressEvent extends BatchQueryProgress {
  event: string
}

export interface IElectronAPI {
  /** The host platform (e.g. 'darwin', 'win32', 'linux'). */
  platform: string
  /** Update the native window-controls overlay colors (Windows only). */
  setTitleBarOverlay: (overlay: { color?: string; symbolColor?: string; height?: number }) => Promise<boolean>
  send: (channel: string, data: unknown) => void
  /** Subscribe to a main-process channel; returns the unsubscribe function. */
  receive: (channel: string, func: (...args: unknown[]) => void) => () => void
  log: (level: string, tag: string, message: string, meta?: Record<string, unknown>) => void
  getSettings: () => Promise<Settings>
  /** Recently used 品相 values (newest first), stored in local settings. */
  getConditionHistory: () => Promise<Array<{ value: string; at: number }>>
  /** Record one confirmed 品相 value; returns the updated history. */
  recordCondition: (value: string) => Promise<Array<{ value: string; at: number }>>
  getSetting: <K extends keyof Settings>(key: K) => Promise<Settings[K] | undefined>
  setSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => Promise<void>
  updateSettings: (values: Partial<Settings>) => Promise<void>
  deleteSetting: <K extends keyof Settings>(key: K) => Promise<void>
  clearSearchCache: () => Promise<void>
  exportSettingsBackup: (password: string) => Promise<SettingsTransferResult>
  importSettingsBackup: (password: string) => Promise<SettingsTransferResult>
  getThrottleStatus: () => Promise<ThrottleStatus>
  getUsdToDisplayRate: (target: DisplayCurrency) => Promise<number>
  executeBatchQuery: (catalogNumbers: string[], platforms?: Platform[]) => Promise<BatchQueryResult[]>
  cancelBatchQuery: () => Promise<void>
  openExternal: (url: string) => Promise<void>
  fetchImage: (url: string, size?: number) => Promise<{ base64: string; mimeType: string } | null>
  /** Original pixel dimensions read locally from the cover bytes. */
  getImageResolution: (url: string) => Promise<ImageResolution | null>
  /** Untouched original bytes for the zoomable cover preview. */
  fetchOriginalImage: (url: string) => Promise<{ base64: string; mimeType: string } | null>
  /** PNG bytes from the OS clipboard, or a reason why none are available. */
  readClipboardImage: () => Promise<ClipboardImageResult>
  getLanStatus: () => Promise<LanServerStatus>
  getLanCandidates: () => Promise<LanCandidate[]>
  applyLanServer: () => Promise<LanServerStatus>
  regenerateLanToken: () => Promise<LanServerStatus>
  setLanSearchAvailability: (available: boolean) => Promise<void>
  setLanSearchCatalogCount: (count: number) => Promise<void>
  setLanSearchState: (state: LanSearchState) => Promise<void>
  getUpdateState: () => Promise<UpdateState>
  checkForUpdates: () => Promise<UpdateState>
  downloadUpdate: () => Promise<UpdateState>
  installUpdate: () => Promise<boolean>
  /**
   * Queue one confirmed 入库 row as a background task. Resolves immediately
   * with a task id; the outcome is pushed on the `feishu:progress` channel.
   */
  syncFeishu: (payload: FeishuSyncPayload) => Promise<FeishuSyncAck>
  /** Re-run a failed background 入库 task using its stored payload. */
  retryFeishuSync: (taskId: string) => Promise<FeishuSyncAck>
  /** Existing editable values for one catalog number (exists=false on any failure). */
  getFeishuRecord: (catalogNumber: string) => Promise<FeishuRecordSnapshot>
  /** Read-only credential/table probe against the current form values. */
  testFeishu: (settings: FeishuSettings) => Promise<FeishuTestResult>
  /** Cached read of archived catalog numbers; force bypasses the TTL/SWR cache. */
  listListingArchive: (force?: boolean) => Promise<ListingArchiveResult>
  /** Full row for one product, read on demand by the 上架 drawer. */
  getListingArchiveDetail: (catalogNumber: string, force?: boolean) => Promise<ListingDetailResult>
  /** Toggle one item's 已上架 cell in the Feishu 汇总表. */
  setListingListed: (
    catalogNumber: string,
    listed: boolean,
    recordId?: string | null
  ) => Promise<ListingActionResult>
  getListingAccounts: () => Promise<ListingAccount[]>
  setListingAccounts: (accounts: ListingAccount[]) => Promise<ListingAccount[]>
  clearListingSession: (accountId: string) => Promise<boolean>
  /** Bind the cover image of the product currently open in the 上架 drawer. */
  setListingCoverContext: (context: ListingCoverContext | null) => Promise<boolean>
  /** Resized bytes of a Feishu attachment cover (locally uploaded images have no URL). */
  fetchListingCoverAttachment: (token: string, size?: number) => Promise<{ base64: string; mimeType: string } | null>
  /** Open the right-hand drawer and load that account's publish page. */
  openListingBrowser: (accountId: string, url?: string) => Promise<ListingBrowserState>
  closeListingBrowser: () => Promise<ListingBrowserState>
  getListingBrowserState: () => Promise<ListingBrowserState>
  setListingBounds: (bounds: ListingViewBounds) => Promise<boolean>
  /** Hide the native view while a renderer overlay (账号管理) is open. */
  setListingOverlayOpen: (open: boolean) => Promise<boolean>
  newListingTab: (accountId: string, url?: string) => Promise<ListingBrowserState>
  activateListingTab: (tabId: string) => Promise<ListingBrowserState>
  closeListingTab: (tabId: string) => Promise<ListingBrowserState>
  navigateListing: (action: ListingNavigateAction, value?: string) => Promise<ListingBrowserState>
  /** Place the hidden 拍立淘 view inside the manual-verification dialog slot. */
  setTaobaoRiskBounds: (bounds: TaobaoViewBounds | null) => Promise<boolean>
  cancelTaobaoRisk: (reason?: 'cancel' | 'timeout') => Promise<boolean>
  getTaobaoRiskState: () => Promise<TaobaoRiskEvent>
}

declare global {
  interface Window {
    electronAPI: IElectronAPI
  }
}

export {}

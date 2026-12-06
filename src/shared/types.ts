export type QueryStatus = 'found' | 'not_found' | 'error' | 'challenge'

export type DisplayCurrency = 'USD' | 'CNY'

/** Platforms supported by the 上架 (listing) page. */
export type ListingPlatform = 'taobao' | 'xianyu' | 'discogs'

/**
 * One seller account. Credentials are never stored: the login session lives in
 * a dedicated `persist:listing-<id>` Electron partition instead.
 */
export interface ListingAccount {
  /** Stable id, also used as the session partition name. */
  id: string
  platform: ListingPlatform
  /** Human-readable alias shown in the account picker. */
  label: string
  /** Publish page URL, editable because marketplace entry points change. */
  publishUrl: string
}

export type Platform =
  | 'discogs'
  | 'ebay'
  | 'smartSearch'
  | 'xianyu'
  | 'taobao'

/** Internal web sources behind the 智能搜索 channel; never a search Platform. */
export type SmartSearchSite =
  | 'kojima'
  | 'cdjapan'
  | 'surugaya'
  | 'yahoo'
  | 'yahoo_closed'
  | 'mercari'

/** Web sources fetched through the structured jp-market scraping pipeline. */
export type JpMarketSourceId = Extract<SmartSearchSite, 'surugaya' | 'yahoo' | 'yahoo_closed' | 'mercari'>

/** Host-scoped cookies for the jp-market web sources, stored encrypted. */
export interface SmartSearchCookies {
  [host: string]: Record<string, string>
}

export interface CDDetails {
  label: string | null
  format: string | null
  country: string | null
  released: string | null
  genre: string | null
}

/** Scalar value for one raw scraper item; kept flat so it is JSON/cache-safe. */
export type RawItemValue = string | number | boolean | null

/** One raw parsed listing, flattened to Feishu-writable scalars (no nested objects/arrays). */
export type RawItem = Record<string, RawItemValue>

export interface QueryResult {
  platform: Platform
  name: string | null
  artist: string | null
  priceMin: number | null
  priceMax: number | null
  coverUrl: string | null
  link: string | null
  status: QueryStatus
  error?: string
  details?: CDDetails
  /** Raw scraper items for the detail panel / resultsJson; absent on not_found/error. */
  rawItems?: RawItem[]
}

/** Settings for archiving a catalog number into a Feishu Bitable table. */
export interface FeishuSettings {
  /** Master switch; disabled and incomplete configs skip every Feishu request. */
  enabled: boolean
  /** Self-built Feishu app credentials, used to obtain a tenant access token. */
  appId: string
  appSecret: string
  /** Bitable app token and table id taken from the table URL. */
  appToken: string
  tableId: string
}

/** Settings for the Apify-powered reverse-image-search sources. */
export interface ApifySettings {
  /** Apify API token; sent as an Authorization: Bearer header, never logged. */
  token: string
  /** Actor id for Taobao keyword search, e.g. `zen-studio~taobao-search-scraper`. The request input is tailored to this actor. */
  taobaoActor: string
  /** Actor id for Xianyu image search, e.g. `zen-studio~goofish-xianyu-visual-search-scraper`. */
  xianyuActor: string
  /** Max Taobao results per run (floored at 10 by the actor); also the number of listings used for min/max. */
  num: number
  /** Max Xianyu listings per run (1-1500). */
  maxItems: number
  /** Wall-clock ceiling for the whole async image-search run, in milliseconds. */
  timeoutMs: number
}

/**
 * 智能搜索配置: only the API key and the web sources it may fetch. The TokenHub
 * endpoint and model are fixed in shared/smart-search.ts. Stored under the
 * legacy `llm` settings key so backups/IPC stay stable.
 */
export interface SmartSearchSettings {
  apiKey: string
  /** Web sources to fetch; an empty list disables the channel (gating). */
  sites: SmartSearchSite[]
}

/** A usable LAN address detected on this computer. */
export interface LanCandidate {
  address: string
  interfaceName: string
}

export type LanServerState = 'disabled' | 'running' | 'error' | 'no_network'

/** Live status of the built-in LAN server (IPC-facing). */
export interface LanServerStatus {
  state: LanServerState
  /** Whether the user has the LAN connection feature switched on. */
  enabled: boolean
  /** Address the server is bound to. Empty means "auto". */
  host: string
  port: number
  /**
   * Full URL including the one-time LAN access token. Only send this to the
   * renderer when it needs to build the QR code; never write it to logs.
   */
  url?: string
  error?: string
}

/** Sources that can translate a CD barcode into a catalog number. */
export type BarcodeProvider = 'discogs'

export type BarcodeCandidateConfidence = 'high' | 'low'

/** A catalog number candidate resolved from a barcode by one source. */
export interface BarcodeCatalogCandidate {
  catalogNumber: string
  title: string
  source: BarcodeProvider
  productUrl?: string
  confidence: BarcodeCandidateConfidence
}

export type LanBarcodeLookupStatus = 'added' | 'candidates' | 'not_found' | 'unavailable' | 'no_token' | 'error'

/** Result of a phone-side barcode lookup submitted to the LAN server. */
export interface LanBarcodeLookupResponse {
  status: LanBarcodeLookupStatus
  /** The normalized barcode that was looked up. */
  barcode: string
  /** Catalog number added automatically (when status is `added`). */
  catalogNumber?: string
  /** Release title shown to the user (when added). */
  title?: string
  /** Source that produced an automatic high-confidence match. */
  source?: BarcodeProvider
  /** Low-confidence candidates the phone user must choose from. */
  candidates?: BarcodeCatalogCandidate[]
  /** Human-readable message for non-success states. */
  message?: string
}

/** Sent from the main process to the desktop renderer after a phone lookup. */
export interface LanCatalogAddedEvent {
  catalogNumber: string
  title?: string
}

/**
 * Stages of the desktop search state machine as mirrored to the phone.
 */
export type LanSearchPhase = 'idle' | 'searching' | 'done'

/** Per-platform status of one catalog number during a desktop search run. */
export interface LanSearchCatalogProgress {
  catalogNumber: string
  platforms: Array<{ platform: string; status: string }>
}

/**
 * Snapshot of the desktop search state machine, pushed from the renderer to
 * the main process and polled by the phone. The `input` field is the sync
 * channel for the phone/desktop search box.
 */
export interface LanSearchState {
  phase: LanSearchPhase
  /** Desktop search box text (phone edits replace it; desktop edits mirror back). */
  input: string
  /** Matches the desktop search box disabled condition (isLoading / isCancelling). */
  busy: boolean
  /** Catalog numbers shown in the current progress panel. */
  catalogs: string[]
  /** Platforms shown in the current progress panel. */
  platforms: string[]
  total: number
  completed: number
  percent: number
  progress: LanSearchCatalogProgress[]
  error: string | null
}

/** Result of a phone-side search control action (input sync / run trigger). */
export interface LanSearchStatusResponse {
  status: 'ok' | 'error' | 'unavailable'
  message?: string
}

export interface Settings {
  discogsToken?: string
  ebayClientId?: string
  ebayClientSecret?: string
  proxyEnabled?: boolean
  proxyHost?: string
  proxyPort?: number
  /** 智能搜索 (OpenAI-compatible endpoint + web sources). */
  llm?: SmartSearchSettings
  /**
   * Host-scoped cookies for the jp-market web sources (incl. cf_clearance).
   * Encrypted like every other setting, included in settings backups and bound
   * to the pinned browser UA and the configured proxy egress IP.
   */
  smartSearchCookies?: SmartSearchCookies
  /** Apify token / actor configuration for the image-search sources. */
  apify?: ApifySettings
  /** Feishu Bitable sink configuration for search-result archiving. */
  feishu?: FeishuSettings
  /** Platforms selected in the search-page source picker; every search queries exactly these. */
  searchPlatforms?: Platform[]
  /** Currency used to display prices in the UI. */
  displayCurrency?: DisplayCurrency
  /** Enable the LAN-only HTTP server so a phone can connect via QR code. */
  lanEnabled?: boolean
  /**
   * IPv4 address the LAN server should bind to. Empty means auto-detect;
   * only private (LAN) IPv4 addresses are accepted.
   */
  lanHost?: string
  /** Port for the LAN server. */
  lanPort?: number
  /**
   * Enabled barcode->catalog-number providers, in lookup priority order.
   * Disabled providers are simply absent from this list.
   */
  barcodeProviders?: BarcodeProvider[]
  /** Directory last used for Excel export; preselected next time. */
  lastExportDirectory?: string
  /**
   * Check GitHub for a new version on startup and download it in the
   * background. Defaults to true when unset.
   */
  autoUpdateEnabled?: boolean
  /** Seller accounts used by the 上架 page; login state is kept in session partitions. */
  listingAccounts?: ListingAccount[]
  /**
   * Recently used 品相 values (newest first). Written only through the dedicated
   * condition-history IPC; deliberately absent from settings backups.
   */
  conditionHistory?: Array<{ value: string; at: number }>
}

/**
 * On-disk shape of a password-protected settings backup.
 *
 * The plaintext payload is the JSON of the exported settings (never the LAN
 * pairing token). Everything needed to re-derive the key except the password
 * itself is stored in the clear; the GCM auth tag is what lets us tell a wrong
 * password apart from a damaged file.
 */
export interface SettingsBackupEnvelope {
  app: 'super-cd-search'
  /** Bump only for breaking changes; unknown higher versions are rejected. */
  formatVersion: 1
  exportedAt: string
  kdf: { algorithm: 'pbkdf2-sha512'; iterations: number; salt: string }
  cipher: { algorithm: 'aes-256-gcm'; iv: string; authTag: string }
  /** Base64 ciphertext of the settings JSON. */
  ciphertext: string
}

export type SettingsTransferErrorCode =
  | 'weak_password'
  | 'bad_password'
  | 'corrupt_file'
  | 'unsupported_version'
  | 'cancelled'
  | 'io_error'

export interface SettingsTransferResult {
  status: 'ok' | 'cancelled' | 'error'
  filePath?: string
  /** Keys that were actually written by an import; empty means nothing changed. */
  importedKeys?: string[]
  errorCode?: SettingsTransferErrorCode
  message?: string
}

export interface BatchQueryProgress {
  catalogNumber: string
  platform: string
  status: 'loading' | 'complete' | 'error' | 'not_found' | 'found' | 'challenge'
  results?: QueryResult[]
}

export interface BatchQueryResult {
  catalogNumber: string
  results: QueryResult[]
}

export interface ThrottleStatus {
  domains: Record<string, {
    pendingRequests: number
    active: boolean
    backoffAttempt: number | null
    nextBackoffDelay: number | null
  }>
}

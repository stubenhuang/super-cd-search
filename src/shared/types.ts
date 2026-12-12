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
  | 'neowing'
  | 'yahooJina'
  | 'ndl'

/** Sites still fetched through the Chrome-rendered HTML/LLM chain. */
export type LegacySmartSearchSite = 'kojima' | 'cdjapan'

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
  /**
   * List/search-page jump URL. Currently only the local 拍立淘 result page;
   * openExternal uses the system browser, without the persist:taobao-search
   * session login state.
   */
  listUrl?: string | null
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

/** Settings for the remaining Apify reverse-image source (Xianyu only). */
export interface ApifySettings {
  /** Apify API token; sent as an Authorization: Bearer header, never logged. */
  token: string
  /** Actor id for Xianyu image search, e.g. `zen-studio~goofish-xianyu-visual-search-scraper`. */
  xianyuActor: string
  /** Max Xianyu listings per run (1-1500). */
  maxItems: number
  /** Wall-clock ceiling for the whole async image-search run, in milliseconds. */
  timeoutMs: number
}

/**
 * 智能搜索配置: the API key, the web sources it may fetch and one whole-channel
 * timeout. The TokenHub endpoint and model are fixed in shared/smart-search.ts.
 * Stored under the legacy `llm` settings key so backups/IPC stay stable.
 */
export interface SmartSearchSettings {
  apiKey: string
  /** Web sources to fetch; an empty list disables the channel (gating). */
  sites: SmartSearchSite[]
  /** Wall-clock ceiling for one catalog's whole-channel lookup, in milliseconds. */
  timeoutMs: number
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
  /** Apify token / actor configuration for the image-search sources. */
  apify?: ApifySettings
  /** Feishu Bitable sink configuration for search-result archiving. */
  feishu?: FeishuSettings
  /** Platforms selected in the search-page source picker; every search queries exactly these. */
  searchPlatforms?: Platform[]
  /** Currency used to display prices in the UI. */
  displayCurrency?: DisplayCurrency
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
 * The plaintext payload is the JSON of the exported public settings. Everything needed to re-derive the key except the password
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

import { app } from 'electron'
import { createHash, createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { hostname, userInfo } from 'os'
import electronStore from 'electron-store'
import type { Settings, SmartSearchSettings, ApifySettings, FeishuSettings, Platform, DisplayCurrency, BarcodeProvider } from '../../shared/types'
import { PLATFORMS, DEFAULT_SEARCH_PLATFORMS, BARCODE_PROVIDERS, DEFAULT_BARCODE_PROVIDERS } from '../../shared/platforms'
import { DEFAULT_SMART_SEARCH_SETTINGS, resolveSmartSearchSettings } from '../../shared/smart-search'
import { normalizeSmartSearchCookies } from '../../shared/smart-search-cookies'
import { DEFAULT_APIFY_SETTINGS, resolveApifySettings } from '../../shared/apify'
import { DEFAULT_FEISHU_SETTINGS } from '../../shared/feishu'
import { normalizeListingAccounts } from '../../shared/listing'
import { logger } from '../logger'

export type { Settings, SmartSearchSettings }

const schema = {
  discogsToken: { type: 'string' as const, default: '' },
  ebayClientId: { type: 'string' as const, default: '' },
  ebayClientSecret: { type: 'string' as const, default: '' },
  proxyEnabled: { type: 'boolean' as const, default: false },
  proxyHost: { type: 'string' as const, default: '' },
  proxyPort: { type: 'number' as const, default: 1080 },
  searchPlatforms: { type: 'array' as const, default: DEFAULT_SEARCH_PLATFORMS },
  displayCurrency: { type: 'string' as const, default: 'USD' },
  lanEnabled: { type: 'boolean' as const, default: false },
  lanHost: { type: 'string' as const, default: '' },
  lanPort: { type: 'number' as const, default: 8787 },
  /** Internal only: randomized access token embedded in the LAN QR URL. */
  lanToken: { type: 'string' as const, default: '' },
  barcodeProviders: { type: 'array' as const, default: DEFAULT_BARCODE_PROVIDERS },
  lastExportDirectory: { type: 'string' as const, default: '' },
  /** 品相 history: local convenience data, never exposed to settings backup. */
  conditionHistory: { type: 'array' as const, default: [] },
  autoUpdateEnabled: { type: 'boolean' as const, default: true },
  /** Seller accounts for the 上架 page; no credentials are stored here. */
  listingAccounts: { type: 'array' as const, default: [] },
  /** Stored under the legacy `llm` key; read-time normalization handles old shapes. */
  llm: {
    type: 'object' as const,
    properties: {
      apiBaseUrl: { type: 'string' as const, default: DEFAULT_SMART_SEARCH_SETTINGS.apiBaseUrl },
      apiKey: { type: 'string' as const, default: '' },
      model: { type: 'string' as const, default: DEFAULT_SMART_SEARCH_SETTINGS.model },
      sites: { type: 'array' as const, default: [] }
    },
    default: {}
  },
  /** Host-scoped cookies for the jp-market web sources; normalized on read/write. */
  smartSearchCookies: { type: 'object' as const, default: {} },
  apify: {
    type: 'object' as const,
    properties: {
      token: { type: 'string' as const, default: '' },
      taobaoActor: { type: 'string' as const, default: DEFAULT_APIFY_SETTINGS.taobaoActor },
      xianyuActor: { type: 'string' as const, default: DEFAULT_APIFY_SETTINGS.xianyuActor },
      num: { type: 'number' as const, default: DEFAULT_APIFY_SETTINGS.num },
      maxItems: { type: 'number' as const, default: DEFAULT_APIFY_SETTINGS.maxItems },
      timeoutMs: { type: 'number' as const, default: DEFAULT_APIFY_SETTINGS.timeoutMs }
    },
    default: {}
  },
  feishu: {
    type: 'object' as const,
    properties: {
      enabled: { type: 'boolean' as const, default: DEFAULT_FEISHU_SETTINGS.enabled },
      appId: { type: 'string' as const, default: DEFAULT_FEISHU_SETTINGS.appId },
      appSecret: { type: 'string' as const, default: DEFAULT_FEISHU_SETTINGS.appSecret },
      appToken: { type: 'string' as const, default: DEFAULT_FEISHU_SETTINGS.appToken },
      tableId: { type: 'string' as const, default: DEFAULT_FEISHU_SETTINGS.tableId }
    },
    default: {}
  }
} as const

const Store = (electronStore as any).default || electronStore

function getEncryptionKey(): string {
  if (process.env.SETTINGS_ENCRYPTION_KEY) {
    return process.env.SETTINGS_ENCRYPTION_KEY
  }
  // Machine-specific key derived from OS identity. Using the os module (rather
  // than process.env.USER/HOSTNAME, which are shell-specific and undefined on
  // Windows) keeps the key stable across terminal/GUI launches.
  let user = 'unknown'
  let host = 'localhost'
  try {
    user = userInfo().username || 'unknown'
    host = hostname() || 'localhost'
  } catch {
    // Extremely rare; fall back to environment variables.
    user = process.env.USER || process.env.USERNAME || 'unknown'
    host = process.env.HOSTNAME || process.env.COMPUTERNAME || 'localhost'
  }
  const machineId = `${user}-${host}-super-cd-search`
  return createHash('sha256').update(machineId).digest('hex').slice(0, 32)
}

function hashMachineId(machineId: string): string {
  return createHash('sha256').update(machineId).digest('hex').slice(0, 32)
}

function osUsername(): string {
  try {
    return userInfo().username || 'unknown'
  } catch {
    return 'unknown'
  }
}

function osHostname(): string {
  try {
    return hostname() || 'localhost'
  } catch {
    return 'localhost'
  }
}

/**
 * Enumerate the machine-ids older versions of the key derivation could have
 * produced. The legacy code used process.env.USER/HOSTNAME, which are missing
 * (or different) under a GUI launch, producing several possible identities.
 */
function legacyMachineIds(): string[] {
  const osUser = osUsername()
  const osHost = osHostname()
  const envUser = process.env.USER || process.env.USERNAME || 'unknown'
  const envHost = process.env.HOSTNAME || process.env.COMPUTERNAME || 'localhost'

  const ids = new Set<string>()
  ids.add(`${envUser}-${envHost}-super-cd-search`)
  ids.add(`${envUser}-localhost-super-cd-search`)
  ids.add(`unknown-${envHost}-super-cd-search`)
  ids.add(`unknown-localhost-super-cd-search`)
  ids.add(`${osUser}-${osHost}-super-cd-search`)
  ids.add(`${osUser}-localhost-super-cd-search`)
  ids.add(`${envUser}-${osHost}-super-cd-search`)
  return [...ids]
}

const AES_ALGORITHM = 'aes-256-cbc'
const SEPARATOR = Buffer.from(':', 'utf8')

function derivePassword(encryptionKey: string, salt: Buffer | string): Buffer {
  return pbkdf2Sync(encryptionKey, salt, 10000, 32, 'sha512')
}

/** Decrypt conf's on-disk format: IV(16 bytes) + ':' + ciphertext. */
function decryptData(data: Buffer, key: string): string | null {
  if (data.length < 17 || data[16] !== SEPARATOR[0]) return null
  const iv = data.subarray(0, 16)
  const ciphertext = data.subarray(17)

  const tryDecrypt = (salt: Buffer | string): string | null => {
    try {
      const decipher = createDecipheriv(AES_ALGORITHM, derivePassword(key, salt), iv)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }

  // Newer conf uses the IV buffer as the pbkdf2 salt; older versions used the
  // IV's string form. Try both.
  return tryDecrypt(iv) ?? tryDecrypt(iv.toString('utf8'))
}

function encryptData(plaintext: string, key: string): Buffer {
  const iv = randomBytes(16)
  const cipher = createCipheriv(AES_ALGORITHM, derivePassword(key, iv), iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, SEPARATOR, encrypted])
}

/**
 * Re-encrypt a settings file left over from an older encryption key with the
 * current key. Must run BEFORE the ElectronStore below is constructed: conf's
 * `useDefaults` validator otherwise overwrites an undecryptable legacy file
 * with schema defaults, silently wiping the user's settings.
 */
function migrateSettingsFile(filePath: string): void {
  let raw: Buffer
  try {
    if (!existsSync(filePath)) return
    raw = readFileSync(filePath)
  } catch {
    return
  }

  const newKey = getEncryptionKey()

  const tryParse = (key: string): string | null => {
    const plaintext = decryptData(raw, key)
    if (plaintext === null) return null
    try {
      JSON.parse(plaintext)
      return plaintext
    } catch {
      return null
    }
  }

  // Already encrypted with the current key — nothing to migrate.
  if (tryParse(newKey) !== null) return

  for (const machineId of legacyMachineIds()) {
    const key = hashMachineId(machineId)
    if (key === newKey) continue
    const plaintext = tryParse(key)
    if (plaintext !== null) {
      try {
        writeFileSync(filePath, encryptData(plaintext, newKey))
      } catch {
        // Write failure: leave the file as-is; the store below will reset.
      }
      return
    }
  }

  // Nothing could decrypt this file. electron-store's clearInvalidConfig would
  // now silently reset every setting to defaults, losing Feishu/Apify/LLM
  // credentials. Keep the unreadable original and log loudly so the user can
  // recover it with a password-protected settings backup instead of losing it
  // without a trace.
  const backupPath = `${filePath}.unrecoverable-${Date.now()}`
  try {
    writeFileSync(backupPath, raw)
    logger.error('settings', 'settings file is unreadable; preserved original and resetting to defaults', {
      backupPath,
      hint: '请用「导出/导入设置备份」的密码备份恢复凭据'
    })
  } catch {
    logger.error('settings', 'settings file is unreadable and the original could not be preserved', { backupPath })
  }
}

const settingsFilePath = join(app.getPath('userData'), 'settings.json')
migrateSettingsFile(settingsFilePath)

const store = new Store({
  schema,
  encryptionKey: getEncryptionKey(),
  name: 'settings',
  // If the store was encrypted with a different key (or the file is corrupt),
  // reset it instead of crashing the whole app on startup.
  clearInvalidConfig: true
})

export function getSettings(): Settings {
  return {
    discogsToken: store.get('discogsToken') as string || undefined,
    ebayClientId: store.get('ebayClientId') as string || undefined,
    ebayClientSecret: store.get('ebayClientSecret') as string || undefined,
    proxyEnabled: store.get('proxyEnabled') as boolean || undefined,
    proxyHost: store.get('proxyHost') as string || undefined,
    proxyPort: store.get('proxyPort') as number || undefined,
    llm: resolveSmartSearchSettings(store.get('llm')),
    smartSearchCookies: normalizeSmartSearchCookies(store.get('smartSearchCookies')),
    apify: resolveApifySettings(store.get('apify') as ApifySettings | undefined),
    feishu: { ...DEFAULT_FEISHU_SETTINGS, ...(store.get('feishu') as FeishuSettings | undefined) },
    // Drop platform ids from older versions that no longer exist (e.g. the
    // removed marketplace channels) so a stale settings file never leaks an
    // unknown platform into a search run.
    searchPlatforms: ((store.get('searchPlatforms') as Platform[]) || DEFAULT_SEARCH_PLATFORMS).filter(p => PLATFORMS.includes(p)),
    displayCurrency: (store.get('displayCurrency') as DisplayCurrency) || 'USD',
    lanEnabled: store.get('lanEnabled') as boolean || undefined,
    lanHost: store.get('lanHost') as string || undefined,
    lanPort: store.get('lanPort') as number || undefined,
    // Old provider ids are dropped here so the settings UI never shows a
    // supplier that no longer exists; an all-stale list self-heals to defaults.
    barcodeProviders: (() => {
      const stored = store.get('barcodeProviders') as BarcodeProvider[] | undefined
      const allowed = (stored ?? []).filter(p => BARCODE_PROVIDERS.includes(p))
      return allowed.length > 0 ? allowed : DEFAULT_BARCODE_PROVIDERS
    })(),
    lastExportDirectory: store.get('lastExportDirectory') as string || undefined,
    autoUpdateEnabled: store.get('autoUpdateEnabled') !== false,
    listingAccounts: normalizeListingAccounts(store.get('listingAccounts'))
  }
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] | undefined {
  // The 智能搜索 config lives under the legacy `llm` key: every reader gets the
  // same normalized shape (including older `enabled`/`platformEnabled` files).
  if (key === 'llm') return resolveSmartSearchSettings(store.get('llm')) as Settings[K]
  if (key === 'smartSearchCookies') return normalizeSmartSearchCookies(store.get(key)) as Settings[K]
  return store.get(key) as Settings[K] | undefined
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  store.set(key, key === 'smartSearchCookies' ? normalizeSmartSearchCookies(value) : value)
}

/** Persist a settings form in one store write, avoiding partially saved UI state. */
export function updateSettings(values: Partial<Settings>): void {
  const normalized = values.smartSearchCookies === undefined
    ? values
    : { ...values, smartSearchCookies: normalizeSmartSearchCookies(values.smartSearchCookies) }
  store.set(normalized)
}

/**
 * Keys that are safe to expose and set via public IPC / settings backup.
 * The LAN pairing token (`lanToken`) is deliberately absent: it is a local
 * randomized credential and must never leave the machine.
 */
export const PUBLIC_SETTING_KEYS = new Set<keyof Settings>([
  'discogsToken', 'ebayClientId', 'ebayClientSecret',
  'proxyEnabled', 'proxyHost', 'proxyPort', 'llm', 'smartSearchCookies', 'apify', 'feishu',
  'searchPlatforms', 'displayCurrency',
  'lanEnabled', 'lanHost', 'lanPort',
  'barcodeProviders', 'lastExportDirectory', 'autoUpdateEnabled', 'listingAccounts'
])

export function deleteSetting<K extends keyof Settings>(key: K): void {
  store.delete(key)
}

/** LAN access token lives in the same encrypted settings file but is never
 * returned by getSettings(); only the LAN server manager reads/writes it. */
export function getLanToken(): string {
  return (store.get('lanToken') as string) || ''
}

export function setLanToken(token: string): void {
  store.set('lanToken', token)
}

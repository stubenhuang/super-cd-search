import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { LISTING_TABS_FILE, normalizeTabState, type ListingTabsState } from '../../shared/listing'
import { errorMessage } from '../../shared/utils'
import { logger } from '../logger'

/** Enabled once at startup with app.getPath('userData'); unit tests skip IO. */
let storeDir: string | null = null

export function initListingTabsStore(dir: string): void {
  storeDir = dir
}

export function readListingTabs(): ListingTabsState {
  if (!storeDir) return normalizeTabState(null)
  try {
    const raw = readFileSync(join(storeDir, LISTING_TABS_FILE), 'utf8')
    return normalizeTabState(JSON.parse(raw))
  } catch {
    return normalizeTabState(null)
  }
}

/** Atomic write: a crash mid-write must not leave a half-parsed JSON file. */
export function writeListingTabs(state: ListingTabsState): void {
  if (!storeDir) return
  const file = join(storeDir, LISTING_TABS_FILE)
  const tmp = `${file}.tmp`
  try {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(tmp, JSON.stringify(state), 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    logger.warn('listing.tabs', 'failed to persist tab state', { error: errorMessage(err) })
  }
}

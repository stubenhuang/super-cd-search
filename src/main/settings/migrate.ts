import { PLATFORMS } from '../../shared/platforms'
import { LEGACY_SMART_SEARCH_SITES } from '../../shared/smart-search'

/**
 * Fold a decrypted (possibly older) settings backup into today's shape.
 * The 智能搜索 config itself is normalized by `resolveSmartSearchSettings` on
 * read, so only the persisted platform selection needs rewriting here.
 * Pure: never writes settings, never mutates the input and keeps backup format
 * version 1 so older exports remain importable.
 */
export function migrateImportedSettings(decoded: Record<string, unknown>): Record<string, unknown> {
  const migrated: Record<string, unknown> = { ...decoded }
  const platforms = decoded.searchPlatforms
  if (Array.isArray(platforms)) {
    const projected = platforms.map(value =>
      (LEGACY_SMART_SEARCH_SITES as readonly string[]).includes(String(value)) ? 'smartSearch' : String(value)
    )
    // PLATFORMS.filter gives canonical order, de-duplicates and drops retired ids.
    migrated.searchPlatforms = PLATFORMS.filter(platform => projected.includes(platform))
  }
  // Backups from the retired Taobao Lens chain still carry two Apify keys.
  // Drop them only when an apify object exists: absent keys must keep whatever
  // value the user currently has (including their Xianyu token).
  const apify = decoded.apify
  if (apify && typeof apify === 'object' && !Array.isArray(apify)) {
    const { lensActor: _lensActor, num: _num, ...rest } = apify as Record<string, unknown>
    migrated.apify = rest
  }
  return migrated
}

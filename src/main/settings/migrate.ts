import { PLATFORMS } from '../../shared/platforms'

/** Old Japanese-site platform ids folded into the single smart-search channel. */
const LEGACY_SMART_SEARCH_SITES = ['kojima', 'cdjapan']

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
      LEGACY_SMART_SEARCH_SITES.includes(String(value)) ? 'smartSearch' : String(value)
    )
    // PLATFORMS.filter gives canonical order, de-duplicates and drops retired ids.
    migrated.searchPlatforms = PLATFORMS.filter(platform => projected.includes(platform))
  }
  return migrated
}

import type { FeishuSyncProgress } from '../../shared/feishu'
import type { ArchiveFormValues } from './archiveForm'

/**
 * In-memory drafts for the 入库 dialog. The dialog unmounts on close, so the
 * owning App keeps one draft per catalog number here. Nothing is written to
 * disk: drafts disappear when the app exits.
 */
export interface ArchiveDraft {
  form: ArchiveFormValues
  updatedAt: number
}

/** Session cap so a long run cannot accumulate one image payload per catalog. */
export const ARCHIVE_DRAFT_MAX = 20

/**
 * Store (or refresh) one draft. Re-inserting the key makes it the newest, and
 * the oldest entries are evicted once the cap is exceeded.
 */
export function putDraft(
  drafts: Map<string, ArchiveDraft>,
  key: string,
  form: ArchiveFormValues,
  now: number = Date.now()
): Map<string, ArchiveDraft> {
  const next = new Map(drafts)
  next.delete(key)
  next.set(key, { form, updatedAt: now })
  const overflow = next.size - ARCHIVE_DRAFT_MAX
  if (overflow > 0) {
    for (const stale of [...next.keys()].slice(0, overflow)) next.delete(stale)
  }
  return next
}

export function draftFormFor(drafts: Map<string, ArchiveDraft>, key: string): ArchiveFormValues | null {
  return drafts.get(key)?.form ?? null
}

/**
 * A draft survives until its background 入库 task really succeeds. Failed /
 * skipped tasks keep it so the user can reopen the dialog and retry; terminal
 * frames without a catalog number cannot identify a draft and clear nothing.
 */
export function draftKeyToClear(progress: FeishuSyncProgress | null | undefined): string | null {
  if (!progress || progress.status !== 'ok') return null
  const key = progress.catalogNumber
  return typeof key === 'string' && key.trim().length > 0 ? key.trim() : null
}

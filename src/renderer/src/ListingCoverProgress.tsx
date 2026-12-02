import type { ListingCoverProgress } from '../../shared/listing'
import { useI18n, type TranslationKey } from './i18n'

/** Text for one stage; `no-cover` gets its own hint instead of a generic error. */
function stageKey(progress: ListingCoverProgress): TranslationKey {
  switch (progress.phase) {
    case 'start': return 'listing.cover.progress.start'
    case 'downloading': return 'listing.cover.progress.downloading'
    case 'attachment': return 'listing.cover.progress.attachment'
    case 'injecting': return 'listing.cover.progress.injecting'
    case 'done': return 'listing.cover.progress.done'
    case 'error':
      return progress.reason === 'no-cover'
        ? 'listing.cover.progress.noCover'
        : 'listing.cover.progress.error'
  }
}

/**
 * Bottom-left progress toast for the automatic cover fill. It lives on the
 * renderer side of the native WebContentsView, so it stays visible while the
 * publish page is open. Stage percentages are fixed milestones, not measured
 * download bytes.
 */
export function ListingCoverProgressToast({ progress }: { progress: ListingCoverProgress }) {
  const { t } = useI18n()
  const failed = progress.phase === 'error'
  const percent = Math.max(0, Math.min(100, Math.round(progress.percent)))
  const state = failed ? 'error' : progress.phase === 'done' ? 'done' : 'running'

  return (
    <div
      className={`listing-cover-progress ${state}`}
      role="status"
      aria-live="polite"
      aria-label={t('listing.cover.progress.title')}
    >
      <div className="listing-cover-progress-head">
        <span>{t(stageKey(progress))}</span>
        {!failed && <span>{percent}%</span>}
      </div>
      <div className="listing-cover-progress-track">
        <div className="listing-cover-progress-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeishuSyncProgress } from '../../shared/feishu'
import { useI18n, type TranslationKey } from './i18n'
import {
  formatSyncTime,
  sortSyncHistory,
  summarizeSyncHistory,
  syncProblemText,
  SYNC_HISTORY_LIMIT,
  type SyncHistoryEntry,
  type SyncHistorySummary
} from './feishuSyncHistory'

/** Grace period for moving the pointer from the trigger into the popover. */
const HOVER_CLOSE_DELAY_MS = 180

interface FeishuSyncIndicatorProps {
  /** Session-only history, already capped at SYNC_HISTORY_LIMIT by App. */
  entries: SyncHistoryEntry[]
  onRetry: (taskId: string) => void
}

function statusText(progress: FeishuSyncProgress, t: (key: TranslationKey, params?: Record<string, string | number>) => string): string {
  switch (progress.status) {
    case 'ok': return t('feishu.progress.phase.done')
    case 'error': return t('feishu.progress.phase.error')
    case 'skipped': return t('feishu.indicator.skipped')
    default: return t(`feishu.progress.phase.${progress.phase}` as TranslationKey)
  }
}

function problemText(progress: FeishuSyncProgress, t: (key: TranslationKey, params?: Record<string, string | number>) => string): string | null {
  if (progress.status === 'skipped') return t('archive.unconfigured')
  if (progress.status === 'ok') return syncProblemText(progress) || null
  if (progress.status !== 'error') return null
  return syncProblemText(progress) || t('archive.failed')
}

function badge(summary: SyncHistorySummary, t: (key: TranslationKey, params?: Record<string, string | number>) => string): { text: string; kind: string } | null {
  switch (summary.tone) {
    case 'running': return { text: t('feishu.indicator.running', { count: summary.running }), kind: 'running' }
    case 'failed': return { text: t('feishu.indicator.failed', { count: summary.failed }), kind: 'failed' }
    case 'done': return { text: t('feishu.indicator.done', { count: summary.total }), kind: 'done' }
    default: return null
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

/**
 * Results-header entry point for background 入库 tasks. Always visible; hover
 * opens the recent-task list, clicking pins it so the pointer can reach the
 * retry buttons inside. Esc / outside click / another click closes a pinned
 * popover.
 */
export function FeishuSyncIndicator({ entries, onRetry }: FeishuSyncIndicatorProps) {
  const { t } = useI18n()
  const [hovered, setHovered] = useState(false)
  const [pinned, setPinned] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const open = pinned || hovered
  const rows = useMemo(() => sortSyncHistory(entries), [entries])
  const summary = useMemo(() => summarizeSyncHistory(entries), [entries])
  const badgeInfo = badge(summary, t)

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setHovered(false)
    }, HOVER_CLOSE_DELAY_MS)
  }, [cancelClose])

  const close = useCallback(() => {
    cancelClose()
    setPinned(false)
    setHovered(false)
  }, [cancelClose])

  const handleToggle = useCallback(() => {
    cancelClose()
    if (pinned) close()
    else {
      setPinned(true)
      setHovered(true)
    }
  }, [cancelClose, close, pinned])

  // Pinned popovers are dismissed like a small dialog: Esc or a click outside.
  useEffect(() => {
    if (!pinned) return
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return
      close()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [pinned, close])

  useEffect(() => () => cancelClose(), [cancelClose])

  return (
    <div
      className="fsi-root"
      ref={rootRef}
      onMouseEnter={() => { cancelClose(); setHovered(true) }}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className={`fsi-trigger${summary.tone === 'empty' ? ' idle' : ''}${pinned ? ' pinned' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={handleToggle}
        title={t('feishu.indicator.hint')}
      >
        <span className="fsi-trigger-label">{t('feishu.indicator.title')}</span>
        {badgeInfo && <span className={`fsi-badge ${badgeInfo.kind}`}>{badgeInfo.text}</span>}
      </button>

      {open && (
        <div className="fsi-popover" role="dialog" aria-label={t('feishu.indicator.title')}>
          <div className="fsi-popover-head">
            <span>{t('feishu.indicator.recent', { count: SYNC_HISTORY_LIMIT })}</span>
            {pinned && <span className="fsi-popover-pin">{t('feishu.indicator.pinned')}</span>}
          </div>
          {rows.length === 0 ? (
            <div className="fsi-empty">{t('feishu.indicator.empty')}</div>
          ) : (
            <div className="fsi-list">
              {rows.map(entry => {
                const { progress } = entry
                const problem = problemText(progress, t)
                const percent = clampPercent(progress.percent)
                return (
                  <div key={progress.taskId} className={`fsi-entry ${progress.status}`}>
                    <div className="fsi-entry-head">
                      <span className="fsi-entry-catalog" title={progress.catalogNumber || undefined}>
                        {progress.catalogNumber || t('feishu.indicator.unknownCatalog')}
                      </span>
                      <span className="fsi-entry-status">{statusText(progress, t)}</span>
                      <span className="fsi-entry-time">{formatSyncTime(entry.startedAt)}</span>
                      <span className="fsi-entry-percent">{percent}%</span>
                    </div>
                    <div className="fsi-entry-bar">
                      <div className="fsi-entry-bar-fill" style={{ width: `${percent}%` }} />
                    </div>
                    {problem && <div className="fsi-entry-problem" title={problem}>{problem}</div>}
                    {progress.status === 'error' && entry.retryable && (
                      <button
                        type="button"
                        className="fsi-entry-retry"
                        onClick={() => onRetry(progress.taskId)}
                      >
                        {t('feishu.progress.retry')}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

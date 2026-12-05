import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { ClarityLevel, CoverClarity } from '../../shared/image-clarity'
import { useI18n, type TranslationKey } from './i18n'

export const CLARITY_LABEL_KEYS = {
  clear: 'archive.clarity.clear',
  fair: 'archive.clarity.fair',
  blurry: 'archive.clarity.blurry',
  unknown: 'archive.clarity.unknown'
} as const satisfies Record<ClarityLevel, TranslationKey>

export type PreviewSource =
  | { kind: 'url'; url: string; clarity: CoverClarity | null; fallback: string | null }
  | { kind: 'local'; dataUrl: string; clarity: CoverClarity | null }

interface ArchiveClarityPreviewProps {
  source: PreviewSource
  /** Zoom button to restore focus to when the preview closes. */
  trigger: HTMLElement | null
  onClose: () => void
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 8
const ZOOM_STEP = 1.25

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
}

/**
 * Zoomable original-image preview for the 入库 dialog. Rendered by
 * `ArchiveModal` through a portal into `document.body`, so it is not clipped by
 * the dialog's 720px / 68vh body. Escape is handled by the dialog (capture),
 * which closes this layer first.
 */
export function ArchiveClarityPreview({ source, trigger, onClose }: ArchiveClarityPreviewProps) {
  const { t } = useI18n()
  const [imageData, setImageData] = useState<string | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ok' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)

  useEffect(() => {
    closeRef.current?.focus()
    return () => {
      if (trigger) requestAnimationFrame(() => trigger.focus())
    }
  }, [trigger])

  useEffect(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [source])

  useEffect(() => {
    let cancelled = false
    if (source.kind === 'local') {
      setImageData(source.dataUrl)
      setLoadState('ok')
      return () => { cancelled = true }
    }
    setImageData(source.fallback)
    setLoadState('loading')
    void window.electronAPI.fetchOriginalImage(source.url)
      .then(result => {
        if (cancelled) return
        if (result) {
          setImageData(`data:${result.mimeType};base64,${result.base64}`)
          setLoadState('ok')
        } else {
          setLoadState('error')
        }
      })
      .catch(() => { if (!cancelled) setLoadState('error') })
    return () => { cancelled = true }
  }, [source, attempt])

  // Native non-passive listener: React's delegated onWheel is passive in React
  // 19, so preventDefault() there would log a console error.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      setZoom(value => clampZoom(value * (event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)))
    }
    stage.addEventListener('wheel', handleWheel, { passive: false })
    return () => stage.removeEventListener('wheel', handleWheel)
  }, [])

  const zoomBy = useCallback((factor: number) => setZoom(value => clampZoom(value * factor)), [])
  const fit = useCallback(() => { setZoom(1); setPan({ x: 0, y: 0 }) }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    dragRef.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    setPan({ x: drag.panX + event.clientX - drag.x, y: drag.panY + event.clientY - drag.y })
  }
  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const clarity = source.clarity
  const levelLabel = t(CLARITY_LABEL_KEYS[clarity?.level ?? 'unknown'])
  const metrics = clarity && clarity.width > 0
    ? t('archive.clarity.detail', { width: clarity.width, height: clarity.height, score: clarity.blurScore })
    : t('archive.clarity.checking')

  return (
    <div
      className="archive-clarity-preview-overlay"
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
    >
      <div className="archive-clarity-preview" role="dialog" aria-modal="true" aria-label={t('archive.preview.title')}>
        <div className="archive-clarity-preview-header">
          <div className="archive-clarity-preview-title">{t('archive.preview.title')}</div>
          <div className="archive-clarity-preview-meta">
            <span className={`archive-clarity-level is-${clarity?.level ?? 'unknown'}`}>{levelLabel}</span>
            <span>{metrics}</span>
            <span className="archive-clarity-preview-hint">{t('archive.preview.hint')}</span>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="archive-clarity-preview-close"
            title={t('archive.preview.close')}
            aria-label={t('archive.preview.close')}
            onClick={onClose}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div
          ref={stageRef}
          className="archive-clarity-preview-stage"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          {imageData && (
            <img
              className="archive-clarity-preview-img"
              src={imageData}
              alt=""
              draggable={false}
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
            />
          )}
          {loadState !== 'ok' && (
            <div className="archive-clarity-preview-status">
              {loadState === 'loading' ? t('archive.preview.loading') : t('archive.preview.loadFailed')}
              {loadState === 'error' && (
                <button type="button" className="archive-clarity-preview-retry" onClick={() => setAttempt(value => value + 1)}>
                  {t('archive.preview.retry')}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="archive-clarity-preview-controls">
          <button type="button" className="archive-clarity-preview-zoom-out" onClick={() => zoomBy(1 / ZOOM_STEP)} title={t('archive.preview.zoomOut')}>
            − {t('archive.preview.zoomOut')}
          </button>
          <button type="button" className="archive-clarity-preview-zoom-in" onClick={() => zoomBy(ZOOM_STEP)} title={t('archive.preview.zoomIn')}>
            + {t('archive.preview.zoomIn')}
          </button>
          <button type="button" className="archive-clarity-preview-zoom-reset" onClick={fit} title={t('archive.preview.fit')}>
            {t('archive.preview.fit')}
          </button>
          <span className="archive-clarity-preview-zoom-value">{Math.round(zoom * 100)}%</span>
        </div>
      </div>
    </div>
  )
}

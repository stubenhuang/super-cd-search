import { memo, useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { CDDetails, FeishuManualFields, FeishuSyncAck, QueryResult } from './electron-api'
import { DETAIL_KEYS, type DetailKey } from '../../shared/details'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'
import {
  buildInitialForm,
  collectImageCandidates,
  formatArchiveCopyText,
  toManualFields,
  validateArchiveForm,
  type ArchiveFormValues
} from './archiveForm'

const DETAIL_LABEL_KEYS: Record<DetailKey, 'detail.label' | 'detail.format' | 'detail.country' | 'detail.released' | 'detail.genre'> = {
  label: 'detail.label',
  format: 'detail.format',
  country: 'detail.country',
  released: 'detail.released',
  genre: 'detail.genre'
}

interface ArchiveModalProps {
  isOpen: boolean
  onClose: () => void
  catalogNumber: string
  results: QueryResult[]
  enrichedDetails?: CDDetails | null
  /** Fire-and-forget: resolves with the ack immediately; the real outcome is
   * delivered later on the `feishu:progress` channel. */
  onSubmit: (manual: FeishuManualFields) => Promise<FeishuSyncAck | void>
}

/** Hook-owning thumbnail so useCoverImage is never called inside a loop. */
const ArchiveImageThumb = memo(function ArchiveImageThumb({ url }: { url: string }) {
  const { containerRef, imageData, error, loaded, onLoad, onError } = useCoverImage(url, { size: 96, lazy: true })
  return (
    <div className="archive-image-thumb" ref={containerRef}>
      {imageData && !error ? (
        <img
          src={imageData}
          className={loaded ? 'loaded' : ''}
          onLoad={onLoad}
          onError={onError}
          alt=""
        />
      ) : (
        <div className="archive-image-fallback" />
      )}
    </div>
  )
})

/**
 * Editable 入库 dialog. Everything shown can be changed; opening it reads the
 * existing Feishu row so hand-maintained values (prices, stock locations) are
 * never silently replaced. Confirming is the only path that writes to Feishu.
 */
export function ArchiveModal({ isOpen, onClose, catalogNumber, results, enrichedDetails, onSubmit }: ArchiveModalProps) {
  const { t } = useI18n()
  const [form, setForm] = useState<ArchiveFormValues>(() => buildInitialForm(results, enrichedDetails, null))
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  /** Guards against a fast double-click before React commits the state above. */
  const submittingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const candidates = useMemo(() => collectImageCandidates(results), [results])

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    setForm(buildInitialForm(results, enrichedDetails, null))
    setLoading(true)
    setSubmitting(false)
    submittingRef.current = false
    setError(null)
    setCopied(false)
    void window.electronAPI.getFeishuRecord(catalogNumber)
      .then(snapshot => {
        if (!cancelled) setForm(buildInitialForm(results, enrichedDetails, snapshot))
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
    // results/enrichedDetails are deliberately snapshotted when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, catalogNumber])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  const setField = useCallback((key: 'name' | 'artist' | 'priceCNY' | 'priceUSD' | 'stockLocation', value: string) => {
    setForm(prev => ({ ...prev, [key]: value }))
  }, [])

  const setDetail = useCallback((key: DetailKey, value: string) => {
    setForm(prev => ({ ...prev, details: { ...prev.details, [key]: value } }))
  }, [])

  const copyText = useMemo(() => formatArchiveCopyText(catalogNumber, form, {
    catalogNumber: t('detail.catalogNumber'),
    album: t('detail.album'),
    artist: t('detail.artist'),
    label: t('detail.label'),
    format: t('detail.format'),
    country: t('detail.country'),
    released: t('detail.released'),
    genre: t('detail.genre')
  }), [catalogNumber, form, t])

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyText)
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = copyText
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }, [copyText])

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current) return
    if (!validateArchiveForm(form)) {
      setError(t('archive.invalidPrice'))
      return
    }
    submittingRef.current = true
    setError(null)
    setSubmitting(true)
    try {
      // onSubmit resolves with the ack right away. The actual result arrives
      // on feishu:progress, so close the dialog immediately instead of making
      // the user wait for an 'ok' that no longer comes back through onSubmit.
      await onSubmit(toManualFields(form))
      onClose()
    } catch {
      setError(t('archive.failed'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [form, onSubmit, onClose, t])

  if (!isOpen) return null

  return (
    <div className="detail-modal-overlay" onClick={onClose}>
      <div
        className="detail-modal archive-modal"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t('archive.title')}
      >
        <div className="detail-modal-header">
          <div className="detail-modal-catalog">{t('archive.title')} · {catalogNumber}</div>
          <button className="detail-modal-close" onClick={onClose} title={t('archive.cancel')}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="detail-modal-body archive-modal-body">
          {loading && <div className="archive-loading">{t('archive.loadingRecord')}</div>}

          <div className="archive-section-title">{t('archive.section.info')}</div>
          <div className="archive-grid">
            <label className="archive-field">
              <span>{t('archive.name')}</span>
              <input value={form.name} onChange={e => setField('name', e.target.value)} />
            </label>
            <label className="archive-field">
              <span>{t('archive.artist')}</span>
              <input value={form.artist} onChange={e => setField('artist', e.target.value)} />
            </label>
            {DETAIL_KEYS.map(key => (
              <label key={key} className="archive-field">
                <span>{t(DETAIL_LABEL_KEYS[key])}</span>
                <input value={form.details[key]} onChange={e => setDetail(key, e.target.value)} />
              </label>
            ))}
          </div>

          <div className="archive-section-title">{t('archive.image')}</div>
          <div className="archive-image-hint">{t('archive.imageHint')}</div>
          <div className="archive-images">
            <label className={`archive-image-option ${form.imageUrl === null ? 'selected' : ''}`}>
              <input
                type="radio"
                name="archive-image"
                checked={form.imageUrl === null}
                onChange={() => setForm(prev => ({ ...prev, imageUrl: null }))}
              />
              <span>{t('archive.noImage')}</span>
            </label>
            {candidates.map(url => (
              <label key={url} className={`archive-image-option ${form.imageUrl === url ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="archive-image"
                  checked={form.imageUrl === url}
                  onChange={() => setForm(prev => ({ ...prev, imageUrl: url }))}
                />
                <ArchiveImageThumb url={url} />
              </label>
            ))}
            {candidates.length === 0 && <span className="archive-image-empty">{t('result.noImage')}</span>}
          </div>

          <div className="archive-section-title">{t('archive.section.price')}</div>
          <div className="archive-grid">
            <label className="archive-field">
              <span>{t('archive.priceCNY')}</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.priceCNY}
                onChange={e => setField('priceCNY', e.target.value)}
                placeholder="0.00"
              />
            </label>
            <label className="archive-field">
              <span>{t('archive.priceUSD')}</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.priceUSD}
                onChange={e => setField('priceUSD', e.target.value)}
                placeholder="0.00"
              />
            </label>
            <label className="archive-field archive-field-wide">
              <span>{t('archive.stockLocation')}</span>
              <textarea
                rows={3}
                value={form.stockLocation}
                onChange={e => setField('stockLocation', e.target.value)}
                placeholder={t('archive.stockLocationHint')}
              />
            </label>
          </div>

          {error && <div className="archive-error">{error}</div>}
        </div>

        <div className="detail-modal-actions archive-modal-actions">
          <button className="detail-modal-copy-btn" onClick={handleCopy}>
            {copied ? t('archive.copied') : t('archive.copy')}
          </button>
          <button className="detail-modal-close-btn" onClick={onClose} disabled={submitting}>
            {t('archive.cancel')}
          </button>
          <button className="archive-confirm-btn" onClick={handleSubmit} disabled={loading || submitting}>
            {submitting ? t('archive.submitting') : t('archive.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

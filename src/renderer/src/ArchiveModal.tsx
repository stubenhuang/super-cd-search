import { memo, useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { ChangeEvent } from 'react'
import type { CDDetails, FeishuManualFields, FeishuSyncAck, QueryResult } from './electron-api'
import { DETAIL_KEYS, type DetailKey } from '../../shared/details'
import type { ConditionHistoryEntry } from '../../shared/conditionHistory'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'
import { ConditionInput } from './ConditionInput'
import type { LocalImageDraft } from './localImage'
import {
  draftFromDataUrl,
  pickFirstImageFile,
  toLocalImageDraft,
  type ImageInputError,
  type ImageInputSource
} from './imageInput'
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

const IMAGE_ERROR_KEYS = {
  unsupported: 'archive.localImageUnsupported',
  tooLarge: 'archive.localImageTooLarge',
  empty: 'archive.localImageEmpty',
  readFailed: 'archive.localImageReadFailed',
  convertFailed: 'archive.imageConvertFailed'
} as const satisfies Record<ImageInputError, string>

function hasDroppedFiles(types: readonly string[] | undefined): boolean {
  return !!types && Array.from(types).includes('Files')
}

interface ArchiveModalProps {
  isOpen: boolean
  onClose: () => void
  catalogNumber: string
  results: QueryResult[]
  enrichedDetails?: CDDetails | null
  /** Stock location snapshotted when the current search was started. */
  defaultStockLocation?: string
  /** Session draft restored after the dialog was closed accidentally. */
  initialDraft?: ArchiveFormValues | null
  /** Real-time draft persistence (called on every form change). */
  onDraftChange?: (catalogNumber: string, form: ArchiveFormValues) => void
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
 * existing Feishu row so hand-maintained values are never silently replaced.
 * A restored session draft wins over both that row and the default location.
 * Confirming is the only path that writes to Feishu.
 */
export function ArchiveModal({
  isOpen,
  onClose,
  catalogNumber,
  results,
  enrichedDetails,
  defaultStockLocation = '',
  initialDraft = null,
  onDraftChange,
  onSubmit
}: ArchiveModalProps) {
  const { t } = useI18n()
  const [form, setForm] = useState<ArchiveFormValues>(() =>
    initialDraft ?? buildInitialForm(results, enrichedDetails, null, defaultStockLocation)
  )
  const [loading, setLoading] = useState(!initialDraft)
  const [submitting, setSubmitting] = useState(false)
  /** Guards against a fast double-click before React commits the state above. */
  const submittingRef = useRef(false)
  /** Distinguishes user edits from the async Feishu read-back. */
  const editedRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [conditionHistory, setConditionHistory] = useState<ConditionHistoryEntry[]>([])
  const [imageError, setImageError] = useState<string | null>(null)
  /** Highlights the image area while a file is dragged over the open dialog. */
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** Limits drop-to-image handling to this dialog, not the whole window. */
  const modalRef = useRef<HTMLDivElement | null>(null)

  const candidates = useMemo(() => collectImageCandidates(results), [results])

  /** Every user change marks the form as edited and is saved as a draft. */
  const applyForm = useCallback((updater: (prev: ArchiveFormValues) => ArchiveFormValues) => {
    editedRef.current = true
    setForm(updater)
  }, [])

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    const draft = initialDraft ?? null
    editedRef.current = false
    setForm(draft ?? buildInitialForm(results, enrichedDetails, null, defaultStockLocation))
    setLoading(!draft)
    setSubmitting(false)
    submittingRef.current = false
    setError(null)
    setImageError(null)
    setDragOver(false)
    setCopied(false)

    void window.electronAPI.getConditionHistory()
      .then(list => { if (!cancelled) setConditionHistory(list) })
      .catch(() => {})

    // A draft is the most recent user intent: do not let the Feishu read
    // overwrite it, and skip the network round-trip altogether.
    if (draft) return () => { cancelled = true }

    void window.electronAPI.getFeishuRecord(catalogNumber)
      .then(snapshot => {
        if (!cancelled && !editedRef.current) {
          setForm(buildInitialForm(results, enrichedDetails, snapshot, defaultStockLocation))
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
    // results/enrichedDetails are deliberately snapshotted when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, catalogNumber])

  /** Real-time, session-only draft saving; a close never loses typed values. */
  useEffect(() => {
    if (!isOpen) return
    onDraftChange?.(catalogNumber, form)
  }, [isOpen, catalogNumber, form, onDraftChange])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  const setField = useCallback((key: 'name' | 'artist' | 'condition' | 'priceCNY' | 'priceUSD' | 'stockLocation', value: string) => {
    applyForm(prev => ({
      ...prev,
      [key]: value,
      ...(key === 'stockLocation' ? { stockLocationDirty: true } : {})
    }))
  }, [applyForm])

  const setDetail = useCallback((key: DetailKey, value: string) => {
    applyForm(prev => ({ ...prev, details: { ...prev.details, [key]: value } }))
  }, [applyForm])

  /** Every image input path ends here: one draft, one selected local image. */
  const applyImageDraft = useCallback((draft: LocalImageDraft) => {
    setImageError(null)
    applyForm(prev => ({ ...prev, imageUrl: null, localImage: draft }))
  }, [applyForm])

  const showImageInputError = useCallback((code: ImageInputError) => {
    setImageError(t(IMAGE_ERROR_KEYS[code]))
  }, [t])

  const acceptImageFile = useCallback(async (file: File, source: ImageInputSource) => {
    const outcome = await toLocalImageDraft(file, source)
    if (!outcome.ok) {
      showImageInputError(outcome.error)
      return
    }
    applyImageDraft(outcome.draft)
  }, [applyImageDraft, showImageInputError])

  const handlePickLocalImage = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Allow choosing the same file again after an error.
    event.target.value = ''
    if (file) void acceptImageFile(file, 'file')
  }, [acceptImageFile])

  /** Button path: read the OS clipboard in the main process as normalized PNG. */
  const handlePasteFromClipboard = useCallback(async () => {
    let result
    try {
      result = await window.electronAPI.readClipboardImage()
    } catch {
      setImageError(t('archive.clipboardReadFailed'))
      return
    }
    if (!result.available) {
      setImageError(t(result.reason === 'tooLarge' ? 'archive.localImageTooLarge' : 'archive.clipboardEmpty'))
      return
    }
    const outcome = draftFromDataUrl(`data:image/png;base64,${result.base64}`, 'clipboard')
    if (!outcome.ok) {
      showImageInputError(outcome.error)
      return
    }
    applyImageDraft(outcome.draft)
  }, [applyImageDraft, showImageInputError, t])

  /**
   * Paste / drop are window-level so they work even when no input has focus.
   * Only image payloads are intercepted: a normal text paste is left alone.
   * File drops are always prevented (otherwise Chromium would navigate the
   * window to the dropped file), but only drops inside this dialog add an image.
   */
  useEffect(() => {
    if (!isOpen) return
    const handlePaste = (event: ClipboardEvent) => {
      const file = pickFirstImageFile(event.clipboardData)
      if (!file) return
      event.preventDefault()
      void acceptImageFile(file, 'paste')
    }
    const handleDragOver = (event: DragEvent) => {
      if (!hasDroppedFiles(event.dataTransfer?.types)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      const target = event.target
      setDragOver(target instanceof Node && !!modalRef.current?.contains(target))
    }
    const handleDragLeave = (event: DragEvent) => {
      const related = event.relatedTarget
      if (!(related instanceof Node) || !modalRef.current?.contains(related)) setDragOver(false)
    }
    const handleDrop = (event: DragEvent) => {
      setDragOver(false)
      const data = event.dataTransfer
      if (!data || (!hasDroppedFiles(data.types) && data.files.length === 0)) return
      event.preventDefault()
      const target = event.target
      if (!(target instanceof Node) || !modalRef.current?.contains(target)) return
      const file = pickFirstImageFile(data)
      if (file) void acceptImageFile(file, 'drop')
    }
    const handleDragEnd = () => setDragOver(false)
    window.addEventListener('paste', handlePaste)
    window.addEventListener('dragover', handleDragOver)
    window.addEventListener('dragleave', handleDragLeave)
    window.addEventListener('drop', handleDrop)
    window.addEventListener('dragend', handleDragEnd)
    return () => {
      window.removeEventListener('paste', handlePaste)
      window.removeEventListener('dragover', handleDragOver)
      window.removeEventListener('dragleave', handleDragLeave)
      window.removeEventListener('drop', handleDrop)
      window.removeEventListener('dragend', handleDragEnd)
    }
  }, [isOpen, acceptImageFile])

  const copyText = useMemo(() => formatArchiveCopyText(catalogNumber, form, {
    catalogNumber: t('detail.catalogNumber'),
    album: t('detail.album'),
    artist: t('detail.artist'),
    label: t('detail.label'),
    format: t('detail.format'),
    country: t('detail.country'),
    released: t('detail.released'),
    genre: t('detail.genre'),
    condition: t('archive.condition')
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
      if (form.condition.trim()) {
        void window.electronAPI.recordCondition(form.condition)
          .then(list => setConditionHistory(list))
          .catch(() => {})
      }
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
        ref={modalRef}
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
            <ConditionInput
              value={form.condition}
              onChange={value => setField('condition', value)}
              history={conditionHistory}
              label={t('archive.condition')}
              placeholder={t('archive.conditionHint')}
              noMatchText={t('archive.conditionNoMatch')}
            />
          </div>

          <div className="archive-section-title">{t('archive.image')}</div>
          <div className="archive-image-hint">{t('archive.imageHint')}</div>
          <div className={`archive-images ${dragOver ? 'drag-over' : ''}`}>
            <label className={`archive-image-option ${!form.localImage && form.imageUrl === null ? 'selected' : ''}`}>
              <input
                type="radio"
                name="archive-image"
                checked={!form.localImage && form.imageUrl === null}
                onChange={() => applyForm(prev => ({ ...prev, imageUrl: null, localImage: null }))}
              />
              <span>{t('archive.noImage')}</span>
            </label>
            {candidates.map(url => (
              <label key={url} className={`archive-image-option ${!form.localImage && form.imageUrl === url ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="archive-image"
                  checked={!form.localImage && form.imageUrl === url}
                  onChange={() => applyForm(prev => ({ ...prev, imageUrl: url, localImage: null }))}
                />
                <ArchiveImageThumb url={url} />
              </label>
            ))}
            {form.localImage && (
              <label className="archive-image-option selected">
                <input
                  type="radio"
                  name="archive-image"
                  checked
                  onChange={() => applyForm(prev => ({ ...prev, imageUrl: null }))}
                />
                <div className="archive-image-thumb">
                  <img src={form.localImage.dataUrl} alt="" />
                </div>
                <span className="archive-image-local-label">{t('archive.localImage')}</span>
              </label>
            )}
            {candidates.length === 0 && !form.localImage && (
              <span className="archive-image-empty">{t('result.noImage')}</span>
            )}
            <div className="archive-image-actions">
              <button type="button" className="archive-upload-button" onClick={() => fileInputRef.current?.click()}>
                {t('archive.uploadLocalImage')}
              </button>
              <button
                type="button"
                className="archive-upload-button archive-paste-button"
                onClick={() => void handlePasteFromClipboard()}
              >
                {t('archive.pasteImage')}
              </button>
              <input
                ref={fileInputRef}
                className="archive-file-input"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handlePickLocalImage}
              />
            </div>
          </div>
          {imageError && <div className="archive-image-error">{imageError}</div>}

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
              <input
                type="text"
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

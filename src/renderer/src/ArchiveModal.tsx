import { memo, useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { ChangeEvent } from 'react'
import { createPortal } from 'react-dom'
import type { CDDetails, FeishuManualFields, FeishuSyncAck, QueryResult } from './electron-api'
import { DETAIL_KEYS, type DetailKey } from '../../shared/details'
import type { ConditionHistoryEntry } from '../../shared/conditionHistory'
import type { CoverClarity } from '../../shared/image-clarity'
import { useCoverImage } from './hooks/useCoverImage'
import { useCoverClarity, useLocalClarity, type ClarityState } from './hooks/useClarity'
import { useI18n } from './i18n'
import { ConditionInput } from './ConditionInput'
import { ArchiveClarityPreview, CLARITY_LABEL_KEYS, type PreviewSource } from './CoverPreview'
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

/** Small magnifier button: an SVG (never an <img>) keeps thumb counts intact. */
function ClarityZoomButton({ onZoom }: { onZoom: (trigger: HTMLElement) => void }) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      className="archive-clarity-zoom"
      title={t('archive.clarity.zoom')}
      aria-label={t('archive.clarity.zoom')}
      onClick={event => {
        event.preventDefault()
        event.stopPropagation()
        onZoom(event.currentTarget)
      }}
    >
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="10.5" cy="10.5" r="6.5" />
        <line x1="15.5" y1="15.5" x2="21" y2="21" />
        <line x1="10.5" y1="7.5" x2="10.5" y2="13.5" />
        <line x1="7.5" y1="10.5" x2="13.5" y2="10.5" />
      </svg>
    </button>
  )
}

/** "清晰 / 一般 / 模糊 / 未知" plus resolution and score, always visible. */
function ClarityBadge({ state }: { state: ClarityState }) {
  const { t } = useI18n()
  const clarity = state.clarity
  const level = clarity?.level ?? 'unknown'
  const hasSize = !!clarity && clarity.width > 0
  const label = state.checking && !clarity ? t('archive.clarity.checking') : t(CLARITY_LABEL_KEYS[level])
  const meta = hasSize
    ? t('archive.clarity.detail', { width: clarity!.width, height: clarity!.height, score: clarity!.blurScore })
    : state.checking ? t('archive.clarity.checking') : t('archive.clarity.unknown')
  const tooltip = hasSize
    ? t('archive.clarity.tooltip', { width: clarity!.width, height: clarity!.height, score: clarity!.blurScore, level: label })
    : t('archive.clarity.hint')
  return (
    <span className={`archive-clarity-badge is-${level}`} title={tooltip}>
      <span className="archive-clarity-badge-level">{label}</span>
      <span className="archive-clarity-meta">{meta}</span>
    </span>
  )
}

interface ArchiveImageOptionProps {
  url: string
  selected: boolean
  onSelect: (url: string) => void
  onPreview: (source: PreviewSource, trigger: HTMLElement) => void
  onClarity: (url: string, clarity: CoverClarity | null) => void
}

/** Hook-owning candidate: thumbnail, blur verdict and magnifier share one element. */
const ArchiveImageOption = memo(function ArchiveImageOption({ url, selected, onSelect, onPreview, onClarity }: ArchiveImageOptionProps) {
  const { containerRef, imageData, error, loaded, onLoad, onError } = useCoverImage(url, { size: 96, lazy: true })
  const clarityState = useCoverClarity(url, containerRef)

  useEffect(() => {
    onClarity(url, clarityState.clarity)
  }, [url, clarityState.clarity, onClarity])

  return (
    <div className={`archive-image-option ${selected ? 'selected' : ''}`}>
      <label className="archive-image-option-pick">
        <input
          type="radio"
          name="archive-image"
          checked={selected}
          onChange={() => onSelect(url)}
        />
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
          <ClarityZoomButton onZoom={trigger => onPreview({
            kind: 'url', url, clarity: clarityState.clarity, fallback: imageData
          }, trigger)} />
        </div>
      </label>
      <ClarityBadge state={clarityState} />
    </div>
  )
})

interface ArchiveModalProps {
  isOpen: boolean
  onClose: () => void
  catalogNumber: string
  results: QueryResult[]
  enrichedDetails?: CDDetails | null
  /** Stock location snapshotted when the current search was started. */
  defaultStockLocation?: string
  /** Session draft restored when the dialog is closed via 取消 / Esc / ×. */
  initialDraft?: ArchiveFormValues | null
  /** Real-time draft persistence (called on every form change). */
  onDraftChange?: (catalogNumber: string, form: ArchiveFormValues) => void
  /** Fire-and-forget: resolves with the ack immediately; the real outcome is
   * delivered later on the `feishu:progress` channel. */
  onSubmit: (manual: FeishuManualFields) => Promise<FeishuSyncAck | void>
}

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
  const [preview, setPreview] = useState<{ source: PreviewSource; trigger: HTMLElement | null } | null>(null)
  /** Verdicts reported by the visible candidate options, for the selected summary. */
  const [clarityByUrl, setClarityByUrl] = useState<Map<string, CoverClarity>>(() => new Map())
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** Limits drop-to-image handling to this dialog, not the whole window. */
  const modalRef = useRef<HTMLDivElement | null>(null)

  const candidates = useMemo(() => collectImageCandidates(results), [results])
  const localClarityState = useLocalClarity(form.localImage?.dataUrl ?? null)

  const openPreview = useCallback((source: PreviewSource, trigger: HTMLElement) => {
    setPreview({ source, trigger })
  }, [])
  const closePreview = useCallback(() => setPreview(null), [])
  const handleClarity = useCallback((url: string, clarity: CoverClarity | null) => {
    setClarityByUrl(prev => {
      if (!clarity) {
        if (!prev.has(url)) return prev
        const next = new Map(prev)
        next.delete(url)
        return next
      }
      if (prev.get(url) === clarity) return prev
      const next = new Map(prev)
      next.set(url, clarity)
      return next
    })
  }, [])

  /** Every user change marks the form as edited and is saved as a draft. */
  const applyForm = useCallback((updater: (prev: ArchiveFormValues) => ArchiveFormValues) => {
    editedRef.current = true
    setForm(updater)
  }, [])

  const handleSelect = useCallback((selectedUrl: string) => {
    applyForm(prev => ({ ...prev, imageUrl: selectedUrl, localImage: null }))
  }, [applyForm])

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
    setPreview(null)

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
      if (e.key !== 'Escape') return
      // Capture phase: close only the preview first, so one Escape never
      // dismisses both layers and no other window listener sees it.
      if (preview) {
        e.preventDefault()
        e.stopImmediatePropagation()
        closePreview()
        return
      }
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [isOpen, onClose, preview, closePreview])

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

  // Use the shared default labels so this copy, the 上架页「复制详情」 and the
  // Feishu `detail` column always produce exactly the same text.
  const copyText = useMemo(
    () => formatArchiveCopyText(catalogNumber, form),
    [catalogNumber, form]
  )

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

  const selectedState: ClarityState = form.localImage
    ? localClarityState
    : {
      clarity: form.imageUrl ? clarityByUrl.get(form.imageUrl) ?? null : null,
      checking: !!form.imageUrl && !clarityByUrl.has(form.imageUrl)
    }
  const selectedClarity = selectedState.clarity
  const selectedSummary = selectedState.checking && !selectedClarity
    ? t('archive.clarity.selectedChecking')
    : selectedClarity && selectedClarity.level !== 'unknown' && selectedClarity.width > 0
      ? t('archive.clarity.selected', {
        level: t(CLARITY_LABEL_KEYS[selectedClarity.level]),
        width: selectedClarity.width,
        height: selectedClarity.height,
        score: selectedClarity.blurScore
      })
      : t('archive.clarity.selectedUnknown')

  if (!isOpen) return null

  return (
    <>
    <div className="detail-modal-overlay">
      <div
        ref={modalRef}
        className="detail-modal archive-modal"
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
          {(form.imageUrl || form.localImage) && (
            <div className="archive-clarity-selected">
              <span>{selectedSummary}</span>
              <span className="archive-clarity-selected-hint">{t('archive.clarity.hint')}</span>
            </div>
          )}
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
              <ArchiveImageOption
                key={url}
                url={url}
                selected={!form.localImage && form.imageUrl === url}
                onSelect={handleSelect}
                onPreview={openPreview}
                onClarity={handleClarity}
              />
            ))}
            {form.localImage && (
              <div className="archive-image-option selected">
                <label className="archive-image-option-pick">
                  <input
                    type="radio"
                    name="archive-image"
                    checked
                    onChange={() => applyForm(prev => ({ ...prev, imageUrl: null }))}
                  />
                  <div className="archive-image-thumb">
                    <img src={form.localImage.dataUrl} alt="" />
                    <ClarityZoomButton onZoom={trigger => openPreview({
                      kind: 'local', dataUrl: form.localImage!.dataUrl, clarity: localClarityState.clarity
                    }, trigger)} />
                  </div>
                </label>
                <span className="archive-image-local-label">{t('archive.localImage')}</span>
                <ClarityBadge state={localClarityState} />
              </div>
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
    {preview && createPortal(
      <ArchiveClarityPreview source={preview.source} trigger={preview.trigger} onClose={closePreview} />,
      document.body
    )}
    </>
  )
}

import React, { useState, useCallback, useEffect, useId, useMemo, useRef } from 'react'
import type { BatchQueryProgressEvent, QueryResult, Platform, DisplayCurrency, BatchQueryResult, LanCatalogAddedEvent, LanSearchState, LanSearchPhase, FeishuManualFields } from './electron-api'
import { SearchSourceSelect } from './SearchSourceSelect'
import { SettingsPanel } from './Settings'
import type { SectionKey } from './Settings'
import { LanPanel } from './LanPanel'
import { ArchiveModal } from './ArchiveModal'
import type { ArchiveFormValues } from './archiveForm'
import { putDraft, draftFormFor, draftKeyToClear, type ArchiveDraft } from './archiveDraft'
import { PlatformDetailPanel } from './PlatformDetailPanel'
import { ResultsHead, SummaryRow } from './ResultsTable'
import { ListingPage } from './ListingPage'
import { FeishuSyncIndicator } from './FeishuSyncIndicator'
import { localErrorProgress, upsertSyncHistory, type SyncHistoryEntry } from './feishuSyncHistory'
import { errorMessage, normalizeCatalogNumber } from '../../shared/utils'
import { platformLabel, DEFAULT_SEARCH_PLATFORMS } from '../../shared/platforms'
import { filterAllowedPlatforms, type GateSettings } from '../../shared/search-sources'
import { makeProgressKey, buildProgressByCatalog } from '../../shared/progress'
import { QueryEvents } from '../../shared/events'
import type { SmartSearchSite } from '../../shared/types'
import { MAX_SEARCH_INPUT_CATALOGS } from '../../shared/search'
import {
  FEISHU_SYNC_PROGRESS_CHANNEL,
  type FeishuSyncAck,
  type FeishuSyncProgress
} from '../../shared/feishu'
import { useUpdateState } from './hooks/useUpdateState'
import { UpdateBanner } from './UpdateBanner'
import { TaobaoRiskDialog } from './TaobaoRiskDialog'
import { useI18n } from './i18n'
import './App.css'

function mergePlatformResults(existing: QueryResult[], incoming: QueryResult[]): QueryResult[] {
  const merged = [...existing]
  for (const newResult of incoming) {
    const idx = merged.findIndex(r => r.platform === newResult.platform)
    if (idx >= 0) {
      merged[idx] = newResult
    } else {
      merged.push(newResult)
    }
  }
  return merged
}

function applyBatchResults(existing: Map<string, QueryResult[]>, batches: BatchQueryResult[]): Map<string, QueryResult[]> {
  const merged = new Map(existing)
  for (const batch of batches) {
    const previous = merged.get(batch.catalogNumber) || []
    merged.set(batch.catalogNumber, mergePlatformResults(previous, batch.results))
  }
  return merged
}

interface ResultCardProps {
  catalogNumber: string
  results: QueryResult[]
  onOpenArchive: (catalogNumber: string) => void
  archived: boolean
  displayCurrency: DisplayCurrency
  usdToCnyRate: number | null
  smartSearchSites: readonly SmartSearchSite[]
}

/** Stable prop for React.memo(ResultCard) when no 智能搜索 sites are checked. */
const EMPTY_SITES: readonly SmartSearchSite[] = []

const ResultCard = React.memo(function ResultCard({ catalogNumber, results, onOpenArchive, archived, displayCurrency, usdToCnyRate, smartSearchSites }: ResultCardProps) {
  const { t } = useI18n()
  const detailId = useId()

  return (
    <div className="result-card">
      <div className="summary-row">
        <SummaryRow
          catalogNumber={catalogNumber}
          results={results}
          displayCurrency={displayCurrency}
          usdToCnyRate={usdToCnyRate}
          onTitleClick={onOpenArchive}
        />
        <div className="summary-col summary-col-archive">
          <button
            type="button"
            className="archive-button"
            onClick={() => onOpenArchive(catalogNumber)}
            title={t('archive.button')}
          >
            {t('archive.button')}
          </button>
          {archived && <span className="archive-flag">{t('archive.archived')}</span>}
        </div>
      </div>
      <PlatformDetailPanel id={detailId} catalogNumber={catalogNumber} results={results} smartSearchSites={smartSearchSites} />
    </div>
  )
})

// Play completion sound using Web Audio API
function playCompletionSound(): void {
  try {
    const audioContext = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)()

    // Create a pleasant completion chime
    const playTone = (frequency: number, startTime: number, duration: number, volume: number = 0.3) => {
      const oscillator = audioContext.createOscillator()
      const gainNode = audioContext.createGain()

      oscillator.connect(gainNode)
      gainNode.connect(audioContext.destination)

      oscillator.type = 'sine'
      oscillator.frequency.setValueAtTime(frequency, startTime)

      gainNode.gain.setValueAtTime(0, startTime)
      gainNode.gain.linearRampToValueAtTime(volume, startTime + 0.01)
      gainNode.gain.exponentialRampToValueAtTime(0.01, startTime + duration)

      oscillator.start(startTime)
      oscillator.stop(startTime + duration)
    }

    const now = audioContext.currentTime
    // Play a pleasant two-tone chime
    playTone(523.25, now, 0.15, 0.2)        // C5
    playTone(659.25, now + 0.15, 0.2, 0.25) // E5
    playTone(783.99, now + 0.35, 0.25, 0.3) // G5

  } catch {
    // Audio context may not be available in some environments
  }
}

function App() {
  const { t } = useI18n()
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  /** Phone-added catalog toast only; 入库 outcomes live in the results header. */
  const [mobileNotice, setMobileNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const mobileNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  /** Session-only, capped history of background 入库 tasks (newest first). */
  const [syncHistory, setSyncHistory] = useState<SyncHistoryEntry[]>([])

  const [isLoading, setIsLoading] = useState(false)
  const [results, setResults] = useState<Map<string, QueryResult[]>>(new Map())
  const [catalogOrder, setCatalogOrder] = useState<string[]>([])
  const [progressStatus, setProgressStatus] = useState<Map<string, string>>(new Map())
  const [completedCatalogs, setCompletedCatalogs] = useState<Set<string>>(new Set())
  const [showSettings, setShowSettings] = useState(false)
  /** Top-level page: the existing search view or the new listing view. */
  const [activeTab, setActiveTab] = useState<'search' | 'listing'>('search')
  const handleTabChange = useCallback((tab: 'search' | 'listing') => {
    setActiveTab(tab)
    // A native WebContentsView always paints above the renderer, so detach it
    // before the search page becomes visible again.
    if (tab === 'search') void window.electronAPI.closeListingBrowser().catch(() => {})
  }, [])
  /** Section the settings panel jumps to when it opens (deep links). */
  const [settingsSection, setSettingsSection] = useState<SectionKey>('api')
  const [showLanPanel, setShowLanPanel] = useState(false)
  const cancelledRef = useRef(false)
  const [isCancelling, setIsCancelling] = useState(false)
  const [searchPlatforms, setSearchPlatforms] = useState<Platform[]>(DEFAULT_SEARCH_PLATFORMS)
  /** Search-page default 库存位置: session-only, never persisted to settings. */
  const [defaultStockLocationInput, setDefaultStockLocationInput] = useState('')
  /** Value snapshotted when the current batch of results was searched. */
  const [searchDefaultStockLocation, setSearchDefaultStockLocation] = useState('')
  /** 入库 dialog drafts (in memory only), keyed by catalog number. */
  const archiveDraftsRef = useRef<Map<string, ArchiveDraft>>(new Map())
  /** Current smart-search/proxy settings; refreshed on mount and after saving. */
  const [gateSettings, setGateSettings] = useState<GateSettings>({})
  const [showArchiveModal, setShowArchiveModal] = useState(false)
  const [selectedCatalog, setSelectedCatalog] = useState<string | null>(null)
  /** Catalog numbers successfully written to Feishu during this result set. */
  const [archivedCatalogs, setArchivedCatalogs] = useState<Set<string>>(new Set())
  const prevIsLoadingRef = useRef(false)
  const [displayCurrency, setDisplayCurrency] = useState<DisplayCurrency>('USD')
  const [usdToCnyRate, setUsdToCnyRate] = useState<number | null>(null)
  // Auto-update state mirrored from the main process (banner only shows while
  // a newer build is being pulled in or is ready to install).
  const { state: updateState, install: installUpdate } = useUpdateState()

  // Platforms queried by the currently running/last search. Snapshotted at
  // search start so the progress panel stays stable during a run.
  const [activePlatforms, setActivePlatforms] = useState<Platform[]>(DEFAULT_SEARCH_PLATFORMS)

  // Read the persisted source selection and the gate inputs (smart-search
  // config, proxy and API credentials). Reused after the panel saves.
  const refreshGateSettings = useCallback(() => {
    void window.electronAPI.getSettings().then(settings => {
      setSearchPlatforms(settings.searchPlatforms ?? DEFAULT_SEARCH_PLATFORMS)
      setGateSettings({
        llm: settings.llm,
        proxyEnabled: settings.proxyEnabled,
        proxyHost: settings.proxyHost,
        proxyPort: settings.proxyPort,
        discogsToken: settings.discogsToken,
        ebayClientId: settings.ebayClientId,
        ebayClientSecret: settings.ebayClientSecret
      })
    }).catch(() => {})
  }, [])

  useEffect(() => {
    refreshGateSettings()
  }, [refreshGateSettings])

  // Read-only projection: state/store keep the original selection so a
  // disabled channel becomes available again as soon as the switches are on.
  const effectivePlatforms = useMemo(
    () => filterAllowedPlatforms(searchPlatforms, gateSettings),
    [searchPlatforms, gateSettings]
  )

  const handleSearchPlatformsChange = useCallback((platforms: Platform[]) => {
    setSearchPlatforms(platforms)
    void window.electronAPI.setSetting('searchPlatforms', platforms).catch(() => {})
  }, [])

  const parseCatalogNumbers = useCallback((input: string): string[] => {
    const lines = input.split(/[\n,]+/).map(s => s.trim()).filter(s => s.length > 0)
    return lines.map(normalizeCatalogNumber)
  }, [])

  const handleInputChange = useCallback((nextInput: string) => {
    const nextCount = parseCatalogNumbers(nextInput).length
    if (nextCount > MAX_SEARCH_INPUT_CATALOGS) {
      setError(t('error.maxCatalog'))
      return
    }
    setInput(nextInput)
    if (error === t('error.maxCatalog')) setError(null)
  }, [error, parseCatalogNumbers, t])

  const handleSearch = useCallback(async () => {
    const catalogNumbers = parseCatalogNumbers(input)

    if (catalogNumbers.length === 0) {
      setError(t('error.noCatalog'))
      return
    }

    if (catalogNumbers.length > MAX_SEARCH_INPUT_CATALOGS) {
      setError(t('error.maxCatalog'))
      return
    }

    // Gated sources are projected out before the IPC call (the main process
    // applies the same filter again), while searchPlatforms keeps the selection.
    const platforms = effectivePlatforms

    if (platforms.length === 0) {
      setError(t(searchPlatforms.length > 0 ? 'error.noAvailablePlatforms' : 'error.noPlatforms'))
      return
    }

    setError(null)
    void window.electronAPI.setLanSearchAvailability(false).catch(() => {})
    setIsLoading(true)
    setProgressStatus(new Map())
    setCompletedCatalogs(new Set())
    setResults(new Map())
    setCatalogOrder(catalogNumbers)
    setArchivedCatalogs(new Set())
    setIsCancelling(false)
    cancelledRef.current = false
    setActivePlatforms(platforms)
    // Snapshot the default location for this batch only. Editing the input
    // afterwards does not change results already on screen.
    setSearchDefaultStockLocation(defaultStockLocationInput.trim())
    window.electronAPI.log('debug', 'app.search', 'search started', { catalogNumbers, platforms })

    try {
      const batchResults = await window.electronAPI.executeBatchQuery(catalogNumbers, platforms)
      window.electronAPI.log('debug', 'app.search', 'search finished', { resultCount: batchResults.length })
      setResults(prev => applyBatchResults(prev, batchResults))
    } catch (err) {
      if (!cancelledRef.current) {
        window.electronAPI.log('warn', 'app.search', 'search failed', { error: errorMessage(err) })
        setError(err instanceof Error ? err.message : t('error.queryFailed'))
      }
    } finally {
      setIsLoading(false)
      setIsCancelling(false)
    }
  }, [input, parseCatalogNumbers, effectivePlatforms, defaultStockLocationInput, t])

  const handleCancel = useCallback(async () => {
    window.electronAPI.log('debug', 'app.search', 'cancel requested')
    cancelledRef.current = true
    setIsCancelling(true)
    await window.electronAPI.cancelBatchQuery()
  }, [])

  useEffect(() => {
    return () => {
      if (mobileNoticeTimerRef.current) clearTimeout(mobileNoticeTimerRef.current)
    }
  }, [])

  // Report whether the desktop search controls are idle to the LAN server.
  // Phone barcode submissions are rejected while a search is in progress
  // (checked again in the main process right before writing).
  useEffect(() => {
    const available = !isLoading && !isCancelling
    void window.electronAPI.setLanSearchAvailability(available).catch(() => {})
    return () => {
      void window.electronAPI.setLanSearchAvailability(false).catch(() => {})
    }
  }, [isLoading, isCancelling])

  // Numbers added from the phone are appended to the search box (deduplicated).
  useEffect(() => {
    const handleCatalogAdded = (...args: unknown[]) => {
      const data = args[0] as LanCatalogAddedEvent
      const catalogNumber = normalizeCatalogNumber(data?.catalogNumber || '')
      if (!catalogNumber) return

      setInput(prev => {
        const existing = parseCatalogNumbers(prev)
        if (existing.includes(catalogNumber)) return prev
        if (existing.length >= MAX_SEARCH_INPUT_CATALOGS) return prev
        const base = prev.trimEnd()
        return base ? `${base}\n${catalogNumber}` : catalogNumber
      })
      setMobileNotice({ kind: 'success', text: t('mobile.addedToast', { catalogNumber }) })
      if (mobileNoticeTimerRef.current) clearTimeout(mobileNoticeTimerRef.current)
      mobileNoticeTimerRef.current = setTimeout(() => setMobileNotice(null), 4000)
    }

    return window.electronAPI.receive('lan:catalog-added', handleCatalogAdded)
  }, [parseCatalogNumbers, t])

  // Phone edits to the search box replace the desktop input. The desktop keeps
  // owning validation (shared catalog limit, error text); the outcome is reflected
  // back to the phone through the search state snapshot.
  useEffect(() => {
    return window.electronAPI.receive('lan:input-changed', (...args: unknown[]) => {
      const text = typeof args[0] === 'string' ? args[0] : ''
      handleInputChange(text)
    })
  }, [handleInputChange])

  // Phone-triggered remote search runs the exact same pipeline as the desktop
  // search button (state machine and progress included).
  useEffect(() => {
    return window.electronAPI.receive('lan:search-requested', () => {
      void handleSearch()
    })
  }, [handleSearch])

  useEffect(() => {
    const handleProgress = (...args: unknown[]) => {
      const data = args[0] as BatchQueryProgressEvent

      if (data.event === QueryEvents.RESULT && data.results) {
        const incomingResults = data.results
        setResults(prev => {
          const newMap = new Map(prev)
          const existing = newMap.get(data.catalogNumber) || []
          newMap.set(data.catalogNumber, mergePlatformResults(existing, incomingResults))
          return newMap
        })
      }

      if (data.event === QueryEvents.COMPLETE) {
        setCompletedCatalogs(prev => {
          const next = new Set(prev)
          next.add(data.catalogNumber)
          return next
        })
      } else if (data.event !== QueryEvents.START && data.platform !== 'all') {
        setProgressStatus(prev => {
          const next = new Map(prev)
          next.set(makeProgressKey(data.catalogNumber, data.platform), data.status)
          return next
        })
      }

      if (data.event === QueryEvents.BATCH_CANCELLED) {
        setIsCancelling(false)
        setIsLoading(false)
      }
    }

    return window.electronAPI.receive(QueryEvents.PROGRESS, handleProgress)
  }, [])

  // Play completion sound when search finishes
  useEffect(() => {
    if (prevIsLoadingRef.current && !isLoading && !cancelledRef.current && results.size > 0) {
      playCompletionSound()
    }
    prevIsLoadingRef.current = isLoading
  }, [isLoading, results.size])

  const hasProgress = completedCatalogs.size > 0 || progressStatus.size > 0
  const catalogNumbers = useMemo(() => parseCatalogNumbers(input), [input, parseCatalogNumbers])

  // Keep the LAN barcode service aware of how many numbers are already in the
  // input so phone scans are rejected when the shared catalog limit is reached.
  useEffect(() => {
    void window.electronAPI.setLanSearchCatalogCount(catalogNumbers.length).catch(() => {})
  }, [catalogNumbers.length])

  const progressPlatforms = activePlatforms
  const progressCatalogs = catalogNumbers
  const totalCount = catalogOrder.length || catalogNumbers.length || 0

  const progressByCatalog = useMemo(() => {
    return buildProgressByCatalog(progressStatus, progressPlatforms)
  }, [progressStatus, progressPlatforms])

  const completedCount = completedCatalogs.size

  const progressPercent = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0

  // Snapshot of the desktop search state machine, pushed to the LAN server so
  // the phone can mirror the search box and follow a remotely triggered run.
  const lanSearchState = useMemo<LanSearchState>(() => {
    let phase: LanSearchPhase = 'idle'
    if (isLoading || isCancelling) phase = 'searching'
    else if (results.size > 0) phase = 'done'

    const progress = progressCatalogs.map(catalogNumber => ({
      catalogNumber,
      platforms: progressPlatforms.map(platform => ({
        platform,
        status: progressByCatalog.get(catalogNumber)?.get(platform) ?? 'pending'
      }))
    }))

    return {
      phase,
      input,
      busy: isLoading || isCancelling,
      catalogs: progressCatalogs,
      platforms: progressPlatforms,
      total: totalCount,
      completed: completedCount,
      percent: progressPercent,
      progress,
      error
    }
  }, [
    isLoading, isCancelling, input, results.size,
    progressCatalogs, progressPlatforms, progressByCatalog, totalCount,
    completedCount, progressPercent, error
  ])

  // Mirror the snapshot to the main process. Debounced so bursts of progress
  // events coalesce into one push.
  useEffect(() => {
    const timer = setTimeout(() => {
      void window.electronAPI.setLanSearchState(lanSearchState).catch(() => {})
    }, 150)
    return () => clearTimeout(timer)
  }, [lanSearchState])

  // Background 入库 feed: the main process returns an ack immediately and
  // pushes phase/terminal frames here. Each frame is folded into a capped,
  // session-only history rendered by the results-header indicator; terminal
  // rows stay until the 11th task pushes them out.
  useEffect(() => {
    return window.electronAPI.receive(FEISHU_SYNC_PROGRESS_CHANNEL, (...args: unknown[]) => {
      const progress = args[0] as FeishuSyncProgress | undefined
      if (!progress || typeof progress.taskId !== 'string') return

      setSyncHistory(prev => upsertSyncHistory(prev, progress, Date.now()))

      if (progress.status === 'ok') {
        if (progress.catalogNumber) {
          const catalogNumber = progress.catalogNumber
          setArchivedCatalogs(prev => new Set(prev).add(catalogNumber))
        }
        // Only a successful background write discards the dialog draft;
        // failed/skipped tasks leave it available for a retry.
        const draftKey = draftKeyToClear(progress)
        if (draftKey) {
          const nextDrafts = new Map(archiveDraftsRef.current)
          nextDrafts.delete(draftKey)
          archiveDraftsRef.current = nextDrafts
        }
      }
    })
  }, [])

  /** An IPC-level failure never reaches the progress channel. Keep it visible
   * as a non-retryable history row instead of silently swallowing it. */
  const reportLocalSyncError = useCallback((err: unknown) => {
    const now = Date.now()
    const progress = localErrorProgress(t('feishu.syncFailed', { error: errorMessage(err) }), now)
    setSyncHistory(prev => upsertSyncHistory(prev, progress, now, false))
  }, [t])

  /** Real-time, session-only draft saving for the 入库 dialog. */
  const handleDraftChange = useCallback((catalogNumber: string, form: ArchiveFormValues) => {
    archiveDraftsRef.current = putDraft(archiveDraftsRef.current, catalogNumber, form)
  }, [])

  const handleOpenArchive = useCallback((catalogNumber: string) => {
    window.electronAPI.log('debug', 'app.archive', 'archive dialog opened', { catalogNumber })
    setSelectedCatalog(catalogNumber)
    setShowArchiveModal(true)
  }, [])

  /** Manual 入库: fire-and-forget. The ack resolves immediately; the real
   * outcome is delivered on the `feishu:progress` channel. */
  const handleArchive = useCallback(async (catalogNumber: string, manual: FeishuManualFields): Promise<FeishuSyncAck | void> => {
    const row = {
      catalogNumber,
      results: results.get(catalogNumber) ?? [],
      manual
    }
    try {
      // Nothing beyond the ack is awaited here — the sync runs in the background.
      const ack = await window.electronAPI.syncFeishu({ rows: [row] })
      return ack
    } catch (err) {
      reportLocalSyncError(err)
    }
  }, [results, reportLocalSyncError])

  /** Retry a failed task. The old row stays as history; the retry arrives as a
   * fresh task id over the progress channel. */
  const handleRetrySync = useCallback((taskId: string) => {
    void window.electronAPI.retryFeishuSync(taskId).catch(reportLocalSyncError)
  }, [reportLocalSyncError])

  const handleCurrencyChange = useCallback((currency: DisplayCurrency) => {
    setDisplayCurrency(currency)
    void window.electronAPI.setSetting('displayCurrency', currency).catch(() => {})
  }, [])

  // Load the saved display currency and pre-fetch the USD -> CNY rate once, so
  // toggling between currencies is instant afterwards.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const saved = await window.electronAPI.getSetting('displayCurrency')
      if (!cancelled) setDisplayCurrency(saved === 'CNY' ? 'CNY' : 'USD')
      const rate = await window.electronAPI.getUsdToDisplayRate('CNY')
      if (!cancelled) setUsdToCnyRate(rate)
    })().catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="app-container">
      <header className="app-header">
        <h1>Super CD Search</h1>
        <div className="app-header-actions">
          <button
            className="lan-button"
            onClick={() => setShowLanPanel(true)}
            title={t('lan.buttonTitle')}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="7" y="2" width="10" height="20" rx="2.5"/>
              <line x1="11" y1="18" x2="13" y2="18"/>
            </svg>
          </button>
          <button
            className="settings-button"
            onClick={() => {
              setSettingsSection('api')
              setShowSettings(true)
            }}
            title={t('settings.buttonTitle')}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
            </svg>
          </button>
        </div>
      </header>
      <nav className="app-tabs" aria-label="主导航">
        <button
          type="button"
          className={activeTab === 'search' ? 'active' : ''}
          onClick={() => handleTabChange('search')}
        >
          {t('tab.search')}
        </button>
        <button
          type="button"
          className={activeTab === 'listing' ? 'active' : ''}
          onClick={() => handleTabChange('listing')}
        >
          {t('tab.listing')}
        </button>
      </nav>
      <main className="app-main">
        {activeTab === 'listing' ? (
          <ListingPage />
        ) : (
          <>
        <aside className="left-panel">
          <div className="panel-header">
            <h2>{t('panel.input')}</h2>
          </div>
          <div className="panel-content">
            <textarea
              className="catalog-input"
              placeholder={t('input.placeholder')}
              value={input}
              onChange={e => handleInputChange(e.target.value)}
              disabled={isLoading || isCancelling}
              rows={10}
            />
            {error && <div className="error-message">{error}</div>}
            {mobileNotice && <div className={`mobile-notice ${mobileNotice.kind}`}>{mobileNotice.text}</div>}
            <label className="default-stock-location">
              <span>{t('input.defaultStockLocation')}</span>
              <input
                type="text"
                className="default-stock-location-input"
                value={defaultStockLocationInput}
                onChange={e => setDefaultStockLocationInput(e.target.value)}
                placeholder={t('input.defaultStockLocationHint')}
                disabled={isLoading || isCancelling}
              />
            </label>
            <SearchSourceSelect
              selected={searchPlatforms}
              onChange={handleSearchPlatformsChange}
              disabled={isLoading || isCancelling}
              gateSettings={gateSettings}
            />
            <div className="search-actions">
              <button
                className="search-button"
                onClick={handleSearch}
                disabled={isLoading || isCancelling}
              >
                {isCancelling ? t('search.cancelling') : isLoading ? t('search.searching') : t('search.button')}
              </button>
              {isLoading && (
                <button
                  className="cancel-button-icon"
                  onClick={handleCancel}
                  disabled={isCancelling}
                  title={t('search.cancelTitle')}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <line x1="18" y1="6" x2="6" y2="18"/>
                    <line x1="6" y1="6" x2="18" y2="18"/>
                  </svg>
                </button>
              )}
            </div>
            {(isLoading || hasProgress) && (
              <div className="run-progress">
                <div className="progress-summary">
                  <span className="progress-label">{t('progress.done', { done: completedCount, total: totalCount })}</span>
                  <span className="progress-percent">{progressPercent}%</span>
                </div>
                <div className="progress-bar-track">
                  <div
                    className="progress-bar-fill"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <div className="progress-catalogs">
                  {progressCatalogs.map(cn => {
                    const platforms = progressByCatalog.get(cn)
                    const isComplete = platforms?.size === progressPlatforms.length &&
                      progressPlatforms.every(p => {
                        const s = platforms?.get(p)
                        return s === 'complete' || s === 'not_found' || s === 'error' || s === 'challenge'
                      })
                    return (
                      <div key={cn} className={`progress-catalog-item ${isComplete ? 'complete' : ''}`}>
                        <span className="progress-catalog-name">{cn}</span>
                        <div className="progress-platforms">
                          {progressPlatforms.map(p => {
                            const status = platforms?.get(p)
                            return (
                              <span
                                key={p}
                                className={`progress-platform-status ${status || 'pending'}`}
                              >
                                <span className="platform-status-icon">
                                  {status === 'loading' && '⏳'}
                                  {status === 'complete' && '✓'}
                                  {status === 'not_found' && '−'}
                                  {status === 'challenge' && '⚠'}
                                  {status === 'error' && '✗'}
                                  {!status && '○'}
                                </span>
                                <span className="platform-status-label">{platformLabel(p)}</span>
                              </span>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </aside>
        <section className="right-panel">
          <div className="panel-header">
            <h2>{t('panel.results')}</h2>
            <div className="panel-header-actions">
              <FeishuSyncIndicator entries={syncHistory} onRetry={handleRetrySync} />
              <div className="currency-toggle" role="group" aria-label="Currency">
                <button
                  type="button"
                  className={displayCurrency === 'USD' ? 'active' : ''}
                  onClick={() => handleCurrencyChange('USD')}
                  title={t('currency.usdTitle')}
                >
                  USD
                </button>
                <button
                  type="button"
                  className={displayCurrency === 'CNY' ? 'active' : ''}
                  onClick={() => handleCurrencyChange('CNY')}
                  title={t('currency.cnyTitle')}
                >
                  CNY
                </button>
              </div>
            </div>
          </div>
          <div className="panel-content">
            {results.size === 0 && !hasProgress && (
              <div className="placeholder-text">
                <svg className="empty-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <circle cx="24" cy="24" r="20" />
                  <circle cx="24" cy="24" r="12" strokeOpacity="0.5" />
                  <circle cx="24" cy="24" r="3" fill="currentColor" stroke="none" />
                </svg>
                <span>{t('results.placeholder')}</span>
              </div>
            )}
            {isCancelling && (
              <div className="progress-area cancelling">
                <div className="spinner" />
                <p>{t('progress.cancelling')}</p>
              </div>
            )}
            {!isCancelling && hasProgress && results.size === 0 && (
              <div className="progress-area">
                <div className="spinner" />
                <p>{t('progress.querying')}</p>
              </div>
            )}
            {results.size > 0 && (
              <div className="results-area">
                <ResultsHead />
                {catalogOrder.map((catalogNumber) => {
                  const resultData = results.get(catalogNumber)
                  if (!resultData) return null
                  return (
                    <ResultCard
                      key={catalogNumber}
                      catalogNumber={catalogNumber}
                      results={resultData}
                      onOpenArchive={handleOpenArchive}
                      archived={archivedCatalogs.has(catalogNumber)}
                      displayCurrency={displayCurrency}
                      usdToCnyRate={usdToCnyRate}
                      smartSearchSites={gateSettings.llm?.sites ?? EMPTY_SITES}
                    />
                  )
                })}
              </div>
            )}
          </div>
        </section>
          </>
        )}
      </main>
      <UpdateBanner state={updateState} onInstall={() => void installUpdate()} />
      <TaobaoRiskDialog />
      <LanPanel isOpen={showLanPanel} onClose={() => setShowLanPanel(false)} />
      <SettingsPanel isOpen={showSettings} onClose={() => { setShowSettings(false); refreshGateSettings() }} onSettingsCommitted={refreshGateSettings} section={settingsSection} />
      {showArchiveModal && selectedCatalog && (
        <ArchiveModal
          isOpen={showArchiveModal}
          onClose={() => setShowArchiveModal(false)}
          catalogNumber={selectedCatalog}
          results={results.get(selectedCatalog) || []}
          defaultStockLocation={searchDefaultStockLocation}
          initialDraft={draftFormFor(archiveDraftsRef.current, selectedCatalog)}
          onDraftChange={handleDraftChange}
          onSubmit={manual => handleArchive(selectedCatalog, manual)}
        />
      )}
    </div>
  )
}

export default App

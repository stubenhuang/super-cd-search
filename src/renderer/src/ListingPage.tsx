import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ArchivedListingSummary, ListingAccount, ListingBrowserState } from './electron-api'
import {
  discogsReleaseUrl,
  emptyBrowserState,
  filterArchivedListings,
  formatListingTime,
  listingEffectiveTime,
  LISTING_ARCHIVE_INVALIDATED_CHANNEL,
  LISTING_COVER_PROGRESS_CHANNEL,
  nextUnlistedCatalog,
  parseListingTimeInput,
  type ListingArchiveInvalidation,
  type ListingCoverProgress
} from '../../shared/listing'
import {
  applyArchiveResult,
  beginArchiveLoad,
  initialArchiveState,
  shouldShowArchiveStatus,
  type ArchiveMode,
  type ArchiveState
} from './listing-archive-state'
import {
  applyDetailResult,
  beginDetailLoad,
  initialDetailState,
  mergeListingDetail,
  type DetailState
} from './listing-detail-state'
import { errorMessage } from '../../shared/utils'
import { computeListingWindow, indexToScrollTop, LISTING_ROW_STEP } from './listing-window'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'
import { LISTING_PLATFORMS, LISTING_PLATFORM_LABEL_KEYS } from './listingPlatform'
import { AccountManager } from './AccountManager'
import { ListingBrowserBar } from './ListingBrowserBar'
import { ListingCoverProgressToast } from './ListingCoverProgress'
import { ListingDetailDrawer } from './ListingDetailDrawer'
import './Listing.css'

interface Notice {
  text: string
  ok: boolean
}

function ListingCover({ url, attachmentToken }: { url: string | null; attachmentToken: string | null }) {
  const { imageData, containerRef } = useCoverImage(url, { size: 64, lazy: true, attachmentToken })
  return (
    <div className="listing-cover-cell" ref={containerRef}>
      {imageData
        ? <img src={imageData} alt="" />
        : <span className="listing-cover-fallback">—</span>}
    </div>
  )
}

export function ListingPage() {
  const { t } = useI18n()
  const [archive, setArchive] = useState<ArchiveState>(initialArchiveState)
  const [query, setQuery] = useState('')
  const [fromTime, setFromTime] = useState('')
  const [toTime, setToTime] = useState('')
  const [onlyUnlisted, setOnlyUnlisted] = useState(true)
  const [accounts, setAccounts] = useState<ListingAccount[]>([])
  const [selected, setSelected] = useState<ArchivedListingSummary | null>(null)
  /** Full row for the open product, fetched on demand with adjacent prefetches. */
  const [detail, setDetail] = useState<DetailState>(initialDetailState)
  /**
   * Filtered-list order frozen when the workspace opened. A snapshot keeps
   * 上一张/下一张 stable: marking a product 已上架 drops it out of `filtered`
   * under 仅显示未上架, but must not make the current position disappear.
   */
  const [workspaceOrder, setWorkspaceOrder] = useState<string[]>([])
  const [activeAccount, setActiveAccount] = useState<ListingAccount | null>(null)
  const [showAccounts, setShowAccounts] = useState(false)
  const [browser, setBrowser] = useState<ListingBrowserState>(emptyBrowserState())
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busyListed, setBusyListed] = useState(false)
  const [focusCatalog, setFocusCatalog] = useState<string | null>(null)
  /** Bumped only by backToList(true), so a silent refresh cannot replay the highlight. */
  const [focusSeq, setFocusSeq] = useState(0)
  const [coverProgress, setCoverProgress] = useState<ListingCoverProgress | null>(null)
  const viewSlotRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const frameRef = useRef<number | null>(null)
  /** Latest progress run; stale frames from an older chooser are ignored. */
  const coverRunRef = useRef<string | null>(null)
  /** Only the newest archive request may paint; the page unmounts on tab switch. */
  const requestSeqRef = useRef(0)
  const unmountedRef = useRef(false)
  const invalidationTimerRef = useRef<number | null>(null)
  const highlightedSeqRef = useRef(-1)
  const detailSeqRef = useRef(0)
  const prefetchTimerRef = useRef<number | null>(null)
  const archiveRef = useRef(archive)
  archiveRef.current = archive
  /** Primitive deps keep the cover-context effect off every render. */
  const selectedCatalog = selected?.catalogNumber ?? null
  const selectedCoverUrl = selected?.coverUrl ?? null
  const selectedAttachmentToken = selected?.coverFileToken ?? null
  const mergedItem = useMemo(
    () => selected ? mergeListingDetail(selected, detail.item) : null,
    [selected, detail.item]
  )

  const showNotice = useCallback((text: string, ok: boolean) => {
    setNotice({ text, ok })
    setTimeout(() => setNotice(null), 3000)
  }, [])

  /**
   * initial = first mount, manual = refresh/retry (force penetrates the cache),
   * silent = an invalidation frame arrived. Only silent keeps focusCatalog, and
   * manual/silent never clear items, so a refresh cannot blank the list.
   */
  const loadArchive = useCallback(async (mode: ArchiveMode = 'initial') => {
    const seq = ++requestSeqRef.current
    if (mode !== 'silent') setFocusCatalog(null)
    setArchive(previous => beginArchiveLoad(previous, mode))
    try {
      const result = await window.electronAPI.listListingArchive(mode === 'manual')
      if (unmountedRef.current || seq !== requestSeqRef.current) return
      // An untrusted read overlapped a Feishu write: keep the old rows on screen.
      const effective = result.untrusted
        ? { ...result, status: 'error' as const, items: [], message: t('listing.archive.refreshPending') }
        : result
      setArchive(previous => applyArchiveResult(previous, effective, mode))
      if (effective.status === 'ok') {
        setSelected(previous => {
          if (!previous) return previous
          return effective.items.find(item => item.catalogNumber === previous.catalogNumber) ?? previous
        })
      }
    } catch (err) {
      if (unmountedRef.current || seq !== requestSeqRef.current) return
      setArchive(previous => applyArchiveResult(previous, {
        status: 'error',
        items: [],
        message: errorMessage(err)
      }, mode))
    }
  }, [t])

  const loadDetail = useCallback(async (catalog: string, force = false) => {
    const seq = ++detailSeqRef.current
    setDetail(previous => beginDetailLoad(previous, catalog, seq))
    try {
      const result = await window.electronAPI.getListingArchiveDetail(catalog, force)
      if (unmountedRef.current || seq !== detailSeqRef.current) return
      setDetail(previous => applyDetailResult(previous, result, seq))
    } catch (err) {
      if (unmountedRef.current || seq !== detailSeqRef.current) return
      setDetail(previous => applyDetailResult(previous, {
        status: 'error',
        item: null,
        message: errorMessage(err)
      }, seq))
    }
  }, [])

  useEffect(() => {
    void loadArchive('initial')
  }, [loadArchive])

  /** One push channel for every cache invalidation; debounce bursts of frames. */
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      if (invalidationTimerRef.current !== null) window.clearTimeout(invalidationTimerRef.current)
    }
  }, [])

  useEffect(() => {
    return window.electronAPI.receive(LISTING_ARCHIVE_INVALIDATED_CHANNEL, (...args: unknown[]) => {
      const frame = args[0] as ListingArchiveInvalidation | undefined
      if (!frame || typeof frame.reason !== 'string') return
      if (frame.reason === 'swr-failed') {
        setArchive(previous => previous.items.length > 0
          ? { ...previous, refreshing: false, refreshError: frame.message || null }
          : previous)
        return
      }
      if (invalidationTimerRef.current !== null) window.clearTimeout(invalidationTimerRef.current)
      invalidationTimerRef.current = window.setTimeout(() => {
        invalidationTimerRef.current = null
        void loadArchive('silent')
        if (selectedCatalog) void loadDetail(selectedCatalog)
      }, 250)
    })
  }, [loadArchive, loadDetail, selectedCatalog])

  useEffect(() => {
    void window.electronAPI.getListingAccounts().then(setAccounts).catch(() => {})
  }, [])

  useEffect(() => {
    return window.electronAPI.receive('listing:tabs', (...args: unknown[]) => {
      const state = args[0] as ListingBrowserState | undefined
      if (state) setBrowser(state)
    })
  }, [])

  /** Cover-injection frames arrive from the main process on a push channel. */
  useEffect(() => {
    return window.electronAPI.receive(LISTING_COVER_PROGRESS_CHANNEL, (...args: unknown[]) => {
      const frame = args[0] as ListingCoverProgress | undefined
      if (!frame || typeof frame.runId !== 'string' || typeof frame.tabId !== 'string') return
      // Another account's tab must not hijack this workspace's progress bar.
      if (browser.activeTabId && frame.tabId !== browser.activeTabId) return
      // Publish pages often fire two choosers in quick succession: only the
      // newest run may paint, so a late frame from the previous run is dropped.
      if (frame.phase === 'start') coverRunRef.current = frame.runId
      else if (coverRunRef.current && frame.runId !== coverRunRef.current) return
      setCoverProgress(frame)
    })
  }, [browser.activeTabId])

  /** Terminal frames clear themselves; a new run replaces the pending timer. */
  useEffect(() => {
    if (!coverProgress || (coverProgress.phase !== 'done' && coverProgress.phase !== 'error')) return
    const delay = coverProgress.phase === 'done' ? 2000 : 5000
    const timer = window.setTimeout(() => setCoverProgress(null), delay)
    return () => window.clearTimeout(timer)
  }, [coverProgress])

  /**
   * Bind the product open in the drawer to the native file chooser. Primitive
   * deps keep this off every render while still covering item, cover and tab
   * changes; a null selection (backToList) clears the binding.
   */
  const coverTabId = selected ? browser.activeTabId : null
  useEffect(() => {
    if (selectedCatalog === null) {
      void window.electronAPI.setListingCoverContext(null).catch(() => {})
      return
    }
    void window.electronAPI.setListingCoverContext({
      catalogNumber: selectedCatalog,
      coverUrl: selectedCoverUrl,
      attachmentToken: selectedAttachmentToken,
      tabId: coverTabId ?? undefined
    }).catch(() => {})
  }, [selectedCatalog, selectedCoverUrl, selectedAttachmentToken, coverTabId])

  useEffect(() => () => {
    void window.electronAPI.setListingCoverContext(null).catch(() => {})
  }, [])

  /** The open product's full row; the drawer renders a merged placeholder meanwhile. */
  useEffect(() => {
    if (!selectedCatalog) {
      setDetail(initialDetailState)
      return
    }
    void loadDetail(selectedCatalog)
  }, [selectedCatalog, loadDetail])

  /** Warm the main-process LRU for adjacent 上一张/下一张 targets only. */
  useEffect(() => {
    if (!selectedCatalog || workspaceOrder.length === 0 || archive.stale) return
    const index = workspaceOrder.indexOf(selectedCatalog)
    if (index < 0) return
    const neighbours = [workspaceOrder[index - 1], workspaceOrder[index + 1]]
      .filter((catalog): catalog is string => typeof catalog === 'string' && catalog !== selectedCatalog)
    if (neighbours.length === 0) return
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = null
      for (const catalog of neighbours) {
        void window.electronAPI.getListingArchiveDetail(catalog).catch(() => {})
      }
    }, 120)
    return () => {
      if (prefetchTimerRef.current !== null) window.clearTimeout(prefetchTimerRef.current)
      prefetchTimerRef.current = null
    }
  }, [selectedCatalog, workspaceOrder, archive.stale])

  /**
   * A WebContentsView always paints above the renderer, so the 账号管理 dialog
   * is only visible while the native view steps aside. A separate unmount hook
   * clears the flag: switching tabs must never leave the view hidden forever.
   */
  useEffect(() => {
    void window.electronAPI.setListingOverlayOpen(showAccounts).catch(() => {})
  }, [showAccounts])
  useEffect(() => () => {
    void window.electronAPI.setListingOverlayOpen(false).catch(() => {})
  }, [])

  /** Keep the native WebContentsView aligned with its DOM placeholder. */
  useEffect(() => {
    const element = viewSlotRef.current
    if (!element || !browser.open) return
    const send = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      void window.electronAPI.setListingBounds({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height
      }).catch(() => {})
    }
    send()
    const observer = new ResizeObserver(send)
    observer.observe(element)
    window.addEventListener('resize', send)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', send)
    }
  }, [browser.open, selected])

  const fromMs = useMemo(() => parseListingTimeInput(fromTime), [fromTime])
  const toBase = useMemo(() => parseListingTimeInput(toTime), [toTime])
  // datetime-local is second-precision; include the whole end second.
  const toMs = toBase === null ? null : toBase + 999

  const filtered = useMemo(
    () => filterArchivedListings(archive.items, { query, onlyUnlisted, fromMs, toMs }),
    [archive.items, query, onlyUnlisted, fromMs, toMs]
  )

  const windowRange = useMemo(
    () => computeListingWindow({ scrollTop, viewportHeight, total: filtered.length }),
    [scrollTop, viewportHeight, filtered.length]
  )

  /** One scroll listener + ResizeObserver; coalesce scroll updates into a frame. */
  useLayoutEffect(() => {
    const element = listRef.current
    if (!element) return
    const measure = () => {
      setViewportHeight(element.clientHeight)
      setScrollTop(element.scrollTop)
    }
    measure()
    const onScroll = () => {
      if (frameRef.current !== null) return
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null
        setScrollTop(element.scrollTop)
      })
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    window.addEventListener('resize', measure)
    return () => {
      element.removeEventListener('scroll', onScroll)
      observer.disconnect()
      window.removeEventListener('resize', measure)
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [selected])

  /** Filters start at the top; a shorter list clamps the scroll offset. */
  useEffect(() => {
    const element = listRef.current
    if (!element) return
    element.scrollTop = 0
    setScrollTop(0)
  }, [query, onlyUnlisted, fromMs, toMs])
  useEffect(() => {
    const element = listRef.current
    if (!element) return
    const max = Math.max(0, filtered.length * LISTING_ROW_STEP - element.clientHeight)
    if (element.scrollTop > max) {
      element.scrollTop = max
      setScrollTop(max)
    }
  }, [filtered.length])

  /** Position in the frozen workspace order; boundaries disable the buttons. */
  const currentIndex = selected ? workspaceOrder.indexOf(selected.catalogNumber) : -1
  const hasPrev = currentIndex > 0
  const hasNext = currentIndex >= 0 && currentIndex < workspaceOrder.length - 1

  /** Scroll back to the product the user just worked on, with a short highlight. */
  useEffect(() => {
    if (selected || !focusCatalog) return
    // A silent refresh changes `filtered` but must not replay the animation.
    if (highlightedSeqRef.current === focusSeq) return
    const index = filtered.findIndex(item => item.catalogNumber === focusCatalog)
    if (index < 0) {
      setFocusCatalog(null)
      return
    }
    const element = listRef.current
    if (element) {
      const target = indexToScrollTop(index, element.clientHeight, filtered.length)
      const far = Math.abs(element.scrollTop - target) > element.clientHeight * 3
      element.scrollTo({ top: target, behavior: far ? 'auto' : 'smooth' })
      setScrollTop(target)
    }
    // Wait until the virtual window actually contains the target row.
    if (index < windowRange.start || index >= windowRange.end) return
    highlightedSeqRef.current = focusSeq
    const timer = window.setTimeout(() => setFocusCatalog(null), 4000)
    return () => window.clearTimeout(timer)
  }, [focusCatalog, focusSeq, selected, filtered, windowRange.start, windowRange.end])

  /** Enter the workspace from the list, freezing the current filtered order. */
  const handleSelect = useCallback((item: ArchivedListingSummary) => {
    setCoverProgress(null)
    coverRunRef.current = null
    setWorkspaceOrder(filtered.map(entry => entry.catalogNumber))
    setSelected(item)
    setFocusCatalog(null)
  }, [filtered])

  /**
   * Switch the left-hand product WITHOUT touching the right-hand WebContentsView:
   * same tabs, same URL, same account, same page state. The cover-context effect
   * re-binds the new product and the main process re-arms its first-image quota.
   */
  const goToItem = useCallback((item: ArchivedListingSummary) => {
    setCoverProgress(null)
    coverRunRef.current = null
    setSelected(item)
    setFocusCatalog(null)
  }, [])

  const goTo = useCallback((offset: number) => {
    if (!selected) return
    const index = workspaceOrder.indexOf(selected.catalogNumber)
    if (index < 0) return
    const targetIndex = index + offset
    if (targetIndex < 0 || targetIndex >= workspaceOrder.length) return
    const target = archive.items.find(item => item.catalogNumber === workspaceOrder[targetIndex])
    if (target) goToItem(target)
  }, [archive.items, goToItem, selected, workspaceOrder])

  /** Switching accounts restores that account's own tabs and login session. */
  const openAccount = useCallback(async (account: ListingAccount) => {
    setActiveAccount(account)
    try {
      const state = await window.electronAPI.openListingBrowser(account.id)
      setBrowser(state)
      if (state.error) showNotice(state.error, false)
    } catch (err) {
      showNotice(errorMessage(err), false)
    }
  }, [showNotice])

  /** Explicit action for opening this product's publish page in the active account. */
  const openProductPage = useCallback(async () => {
    if (!activeAccount || !selected) return
    if (activeAccount.platform === 'discogs' && !detail.item) {
      showNotice(t('listing.detail.loading'), true)
      return
    }
    const releaseUrl = activeAccount.platform === 'discogs' && detail.item
      ? discogsReleaseUrl(detail.item)
      : null
    if (activeAccount.platform === 'discogs' && !releaseUrl) {
      showNotice(t('listing.discogs.noRelease'), true)
    }
    const target = releaseUrl ?? activeAccount.publishUrl
    if (!target) return
    try {
      const state = await window.electronAPI.openListingBrowser(activeAccount.id, target)
      setBrowser(state)
    } catch (err) {
      showNotice(errorMessage(err), false)
    }
  }, [activeAccount, detail.item, selected, showNotice, t])

  /**
   * Right-hand drawer's 返回列表: the ONLY way back to the list. It closes the
   * native view (which always paints above the renderer), keeps every filter as
   * the user left it, and scroll-highlights the product they just worked on.
   */
  const backToList = useCallback(async (focus = false) => {
    await window.electronAPI.closeListingBrowser().catch(() => {})
    const catalog = selected?.catalogNumber ?? null
    setCoverProgress(null)
    coverRunRef.current = null
    setSelected(null)
    setActiveAccount(null)
    setWorkspaceOrder([])
    if (!focus || !catalog) return
    setFocusCatalog(catalog)
    setFocusSeq(previous => previous + 1)
  }, [selected])

  const applyListed = useCallback(async (listed: boolean) => {
    if (!selected || busyListed) return
    setBusyListed(true)
    try {
      const result = await window.electronAPI.setListingListed(
        selected.catalogNumber, listed, selected.recordId
      )
      if (!result.ok) {
        showNotice(result.message || t('listing.listed.failed'), false)
        return
      }
      const catalog = selected.catalogNumber
      setArchive(previous => previous.kind === 'ok'
        ? {
          ...previous,
          items: previous.items.map(item => item.catalogNumber === catalog ? { ...item, listed } : item)
        }
        : previous)
      setSelected(previous => previous ? { ...previous, listed } : previous)
      // Undoing keeps the workspace open so it can be re-listed elsewhere.
      if (!listed) {
        showNotice(t('listing.listed.undone'), true)
        return
      }
      // Marking listed jumps to the next 未上架 product in the frozen filtered
      // order. The WebContentsView and every list filter stay exactly as they
      // are. Listed products are skipped even when 仅显示未上架 is unchecked.
      // `archiveRef` holds the latest rows, so a local patch cannot race a
      // silent refresh that replaced `archive.items` mid-request.
      const items = archiveRef.current.items
      // The pre-update flag for `catalog` may still be false, so add it explicitly.
      const listedCatalogs = new Set(
        items.filter(item => item.listed).map(item => item.catalogNumber)
      )
      listedCatalogs.add(catalog)
      const nextCatalog = nextUnlistedCatalog(workspaceOrder, catalog, listedCatalogs)
      const nextItem = nextCatalog
        ? items.find(item => item.catalogNumber === nextCatalog) ?? null
        : null
      if (nextItem) {
        goToItem(nextItem)
        showNotice(t('listing.listed.done'), true)
      } else {
        // No next 未上架 product: stay on the (now listed) current product.
        showNotice(t('listing.listed.noNext'), true)
      }
    } catch (err) {
      showNotice(errorMessage(err), false)
    } finally {
      setBusyListed(false)
    }
  }, [busyListed, goToItem, selected, showNotice, t, workspaceOrder])

  const saveAccounts = useCallback(async (next: ListingAccount[]) => {
    const saved = await window.electronAPI.setListingAccounts(next)
    setAccounts(saved)
    setActiveAccount(previous => previous ? saved.find(account => account.id === previous.id) ?? null : null)
    const state = await window.electronAPI.getListingBrowserState().catch(() => null)
    if (state) setBrowser(state)
    showNotice(t('listing.accounts.saved'), true)
  }, [showNotice, t])

  return (
    <div className="listing-page">
      <div className="listing-toolbar">
        <h2>{t('listing.archiveTitle')}</h2>
        <input
          type="search"
          className="listing-search"
          placeholder={t('listing.searchPlaceholder')}
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
        <div className="listing-time-range" title={t('listing.time.title')}>
          <input
            type="datetime-local"
            step={1}
            aria-label={t('listing.time.from')}
            value={fromTime}
            onChange={event => setFromTime(event.target.value)}
          />
          <span className="listing-time-sep">—</span>
          <input
            type="datetime-local"
            step={1}
            aria-label={t('listing.time.to')}
            value={toTime}
            onChange={event => setToTime(event.target.value)}
          />
        </div>
        <label className="listing-filter-toggle">
          <input
            type="checkbox"
            checked={onlyUnlisted}
            onChange={event => setOnlyUnlisted(event.target.checked)}
          />
          {t('listing.onlyUnlisted')}
        </label>
        <span className="listing-count">{t('listing.count', { count: filtered.length })}</span>
        <button type="button" onClick={() => void loadArchive('manual')}>{t('listing.refresh')}</button>
        <button type="button" onClick={() => setShowAccounts(true)}>{t('listing.manageAccounts')}</button>
      </div>

      {shouldShowArchiveStatus(archive) && (
        <div
          className={`listing-archive-status ${archive.refreshError ? 'error' : ''}`}
          aria-live="polite"
        >
          {archive.fetchedAt !== null && (
            <span>{t('listing.archive.lastUpdated', { time: formatListingTime(archive.fetchedAt) })}</span>
          )}
          {archive.stale && !archive.refreshError && <span>{t('listing.archive.stale')}</span>}
          {archive.refreshing && (
            <>
              <span className="listing-refresh-spinner" aria-hidden="true" />
              <span>{t('listing.archive.refreshing')}</span>
            </>
          )}
          {archive.refreshError && (
            <span>{t('listing.archive.refreshFailed', { message: archive.refreshError })}</span>
          )}
        </div>
      )}

      <div className="listing-body">
        {selected ? (
          <div className="listing-workspace">
            <div className="listing-workspace-left">
              <div className="listing-workspace-nav">
                <button
                  type="button"
                  className="listing-nav-btn"
                  disabled={!hasPrev}
                  onClick={() => goTo(-1)}
                >
                  ← {t('listing.prev')}
                </button>
                <span className="listing-nav-position">
                  {currentIndex >= 0 ? `${currentIndex + 1} / ${workspaceOrder.length}` : '—'}
                </span>
                <button
                  type="button"
                  className="listing-nav-btn"
                  disabled={!hasNext}
                  onClick={() => goTo(1)}
                >
                  {t('listing.next')} →
                </button>
              </div>

              <div className="listing-account-panel">
                <h4>{t('listing.selectAccount')}</h4>
                {accounts.length === 0 ? (
                  <p>{t('listing.noAccounts')}</p>
                ) : (
                  LISTING_PLATFORMS.map(platform => {
                    const group = accounts.filter(account => account.platform === platform)
                    if (group.length === 0) return null
                    return (
                      <div className="listing-account-group" key={platform}>
                        <span className="listing-platform-pill">
                          {t(LISTING_PLATFORM_LABEL_KEYS[platform])}
                        </span>
                        <div className="listing-account-options">
                          {group.map(account => (
                            <button
                              key={account.id}
                              type="button"
                              className={activeAccount?.id === account.id ? 'active' : ''}
                              onClick={() => void openAccount(account)}
                            >
                              {account.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )
                  })
                )}
                {activeAccount && (
                  <button type="button" className="listing-open-product" onClick={() => void openProductPage()}>
                    {t('listing.openProductPage')}
                  </button>
                )}
              </div>

              {selected && mergedItem && (
                <ListingDetailDrawer
                  item={mergedItem}
                  loading={detail.kind === 'loading'}
                  degraded={detail.kind === 'error' || detail.kind === 'not-found'}
                  detailReady={detail.kind === 'ok' && detail.item !== null && detail.catalog === selectedCatalog}
                  onRetryDetail={() => void loadDetail(selected.catalogNumber, true)}
                  busyListed={busyListed}
                  onSetListed={listed => void applyListed(listed)}
                  onNotice={showNotice}
                />
              )}
            </div>

            <div className="listing-workspace-right">
              <ListingBrowserBar state={browser} onClose={() => void backToList(true)} />
              <div className="listing-view-slot" ref={viewSlotRef}>
                {!browser.open && <span className="listing-view-placeholder">{t('listing.browser.empty')}</span>}
              </div>
              {activeAccount && browser.open && (
                <div className="listing-active-account">{activeAccount.label}</div>
              )}
            </div>
          </div>
        ) : (
          <div className="listing-list" ref={listRef}>
            {archive.kind === 'loading' && <p className="listing-state-text">{t('listing.loading')}</p>}
            {archive.kind === 'unconfigured' && (
              <div className="listing-state-box">
                <p>{archive.message || t('listing.unconfigured')}</p>
              </div>
            )}
            {archive.kind === 'error' && (
              <div className="listing-state-box error">
                <p>{t('listing.loadFailed', { message: archive.message || '' })}</p>
                <button type="button" onClick={() => void loadArchive('manual')}>{t('listing.retry')}</button>
              </div>
            )}
            {archive.kind === 'ok' && filtered.length === 0 && (
              <p className="listing-state-text">{t('listing.empty')}</p>
            )}
            {archive.kind === 'ok' && filtered.length > 0 && (
              <div
                className="listing-list-inner"
                style={{ height: filtered.length * LISTING_ROW_STEP + 28 }}
              >
                <div
                  className="listing-list-window"
                  style={{ transform: `translateY(${windowRange.padTop}px)` }}
                >
                  {filtered.slice(windowRange.start, windowRange.end).map((item, offset) => (
                    <div
                      key={item.catalogNumber}
                      data-index={windowRange.start + offset}
                      data-catalog={item.catalogNumber}
                      className={`listing-row ${focusCatalog === item.catalogNumber ? 'listing-row-focused' : ''}`}
                    >
                      <ListingCover url={item.coverUrl} attachmentToken={item.coverFileToken} />
                      <div className="listing-row-main">
                        <strong>{item.name || item.catalogNumber}</strong>
                        <span>{item.catalogNumber}{item.artist ? ` — ${item.artist}` : ''}</span>
                        <span className="listing-row-time">{t('listing.time.title')} {formatListingTime(listingEffectiveTime(item))}</span>
                      </div>
                      <span className="listing-listed-slot">
                        {item.listed && <span className="listing-listed-badge">{t('listing.listed.badge')}</span>}
                      </span>
                      <span className={`listing-row-status status-${item.status ?? 'none'}`}>{item.status || '—'}</span>
                      <button type="button" className="listing-publish-btn" onClick={() => handleSelect(item)}>
                        {t('listing.publish')}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {showAccounts && (
        <AccountManager
          accounts={accounts}
          onSave={saveAccounts}
          onClose={() => setShowAccounts(false)}
        />
      )}
      {coverProgress && <ListingCoverProgressToast progress={coverProgress} />}
      {notice && (
        <div className={`listing-toast ${notice.ok ? '' : 'error'} ${coverProgress ? 'above' : ''}`}>
          {notice.text}
        </div>
      )}
    </div>
  )
}

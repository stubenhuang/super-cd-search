import { memo, useCallback, useEffect, useState } from 'react'
import type { MouseEvent } from 'react'
import type { Platform, QueryResult, RawItem, SmartSearchSite } from '../../shared/types'
import { platformLabel } from '../../shared/platforms'
import { errorMessage } from '../../shared/utils'
import { TaobaoListDialog } from './TaobaoListDialog'
import { TaobaoListFallback } from './TaobaoListFallback'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'
import {
  DEFAULT_DETAIL_ROWS,
  MAX_DETAIL_ROWS,
  capRows,
  detailColumns,
  detailImageUrl,
  detailLink,
  detailPrice,
  firstRawValue,
  formatRawValue,
  getPlatformTabs,
  nextDetailRowLimit,
  platformListLinks,
  taobaoListFallbackItems
} from './platformDetail'
import type { DetailColumn, PlatformListLink } from './platformDetail'

interface PlatformDetailPanelProps {
  /** Id of the toggle button's `aria-controls` target. */
  id: string
  catalogNumber: string
  results: QueryResult[]
  /** Currently checked 智能搜索 web sources; only these get list-page links. */
  smartSearchSites?: readonly SmartSearchSite[]
}

/** Shared by detail-table links and the list-page links above the table. */
function openExternalLink(url: string): void {
  window.electronAPI.openExternal(url).catch(err => {
    window.electronAPI.log('warn', 'platformDetail.externalLink', 'failed to open external link', {
      error: errorMessage(err)
    })
  })
}

function handleExternalLinkClick(e: MouseEvent<HTMLAnchorElement>, url: string): void {
  e.preventDefault()
  openExternalLink(url)
}

interface PlatformListLinksProps {
  links: readonly PlatformListLink[]
  onNativeView: () => void
}

function PlatformListLinks({ links, onNativeView }: PlatformListLinksProps) {
  const { t } = useI18n()
  if (links.length === 0) return null
  return (
    <div className="platform-detail-list-links">
      <span className="platform-detail-list-links-title">{t('platformDetail.listLinks')}</span>
      {links.map(link => (
        <span className="platform-detail-list-link-item" key={link.id}>
          <span className="platform-detail-list-link-label">{link.label}</span>
          <a
            className="platform-detail-list-link"
            href={link.url}
            title={link.label}
            aria-label={`${link.label} ${t('platformDetail.openListPage')}`}
            rel="noopener noreferrer"
            {...(link.nativeView ? { 'data-native-view': 'true' } : {})}
            onClick={e => {
              e.preventDefault()
              if (link.nativeView) onNativeView()
              else handleExternalLinkClick(e, link.url)
            }}
            {...(link.nativeView ? {
              onAuxClick: (e: MouseEvent<HTMLAnchorElement>) => {
                if (e.button === 1) {
                  e.preventDefault()
                  onNativeView()
                }
              }
            } : {})}
          >
            {t('platformDetail.openListPage')}
          </a>
        </span>
      ))}
    </div>
  )
}

/** One cover cell: a hook-owning sub-component so hooks are never called in a loop. */
const CoverCell = memo(function CoverCell({ url, fallback }: { url: string | null; fallback: string }) {
  const {
    containerRef,
    imageData,
    error,
    loaded,
    onLoad,
    onError
  } = useCoverImage(url, { size: 64, lazy: true })

  return (
    <div className="detail-cover-cell" ref={containerRef}>
      {url && !error ? (
        <>
          {!imageData && <div className="detail-cover-placeholder" />}
          <img
            src={imageData || ''}
            className={`detail-cover-thumb ${loaded ? 'loaded' : ''}`}
            onLoad={onLoad}
            onError={onError}
            style={{ display: imageData ? 'block' : 'none' }}
            alt=""
          />
        </>
      ) : (
        <span className="detail-cover-fallback">{fallback}</span>
      )}
    </div>
  )
})

interface PlatformTableProps {
  platform: Platform
  items: readonly RawItem[]
  panelId: string
}

function PlatformTable({ platform, items, panelId }: PlatformTableProps) {
  const { t } = useI18n()
  const columns = detailColumns(platform)
  // The table remounts when the tab or its first-row identity changes, so
  // progress-driven result updates cannot keep a stale expansion.
  const [limit, setLimit] = useState(DEFAULT_DETAIL_ROWS)
  const effectiveLimit = Math.min(Math.max(limit, DEFAULT_DETAIL_ROWS), items.length, MAX_DETAIL_ROWS)
  const { shown, hidden } = capRows(items, effectiveLimit)
  const expanded = shown.length > DEFAULT_DETAIL_ROWS
  const canExpand = hidden > 0 && effectiveLimit < MAX_DETAIL_ROWS
  const addedRows = Math.max(0, nextDetailRowLimit(effectiveLimit, items.length) - effectiveLimit)
  const tableId = `${panelId}-table`

  const renderCell = (col: DetailColumn, item: RawItem) => {
    const className = `col-${col.kind}`
    switch (col.kind) {
      case 'image':
        return (
          <td key={col.kind} className={className}>
            <CoverCell url={detailImageUrl(item, col)} fallback={t('result.noImage')} />
          </td>
        )
      case 'link': {
        const url = detailLink(item, col)
        return (
          <td key={col.kind} className={className} title={url ?? undefined}>
            {url ? (
              <a
                className="detail-link"
                href={url}
                rel="noopener noreferrer"
                onClick={e => handleExternalLinkClick(e, url)}
              >
                {t('platformDetail.openLink')}
              </a>
            ) : formatRawValue(null)}
          </td>
        )
      }
      case 'price': {
        const text = detailPrice(item, col)
        return <td key={col.kind} className={className} title={text}>{text}</td>
      }
      default: {
        const text = formatRawValue(firstRawValue(item, col.keys))
        return <td key={col.kind} className={className} title={text}>{text}</td>
      }
    }
  }

  return (
    <div
      className="platform-detail-table-scroll"
      role="tabpanel"
      id={`${panelId}-panel`}
      aria-labelledby={`${panelId}-tab-${platform}`}
    >
      <table className="platform-detail-table" id={tableId}>
        <thead>
          <tr>
            {columns.map(col => <th key={col.kind} className={`col-${col.kind}`} scope="col">{t(col.labelKey)}</th>)}
          </tr>
        </thead>
        <tbody>
          {shown.map((item, index) => (
            <tr key={`${platform}-${index + 1}`}>
              {columns.map(col => renderCell(col, item))}
            </tr>
          ))}
        </tbody>
      </table>
      {(canExpand || expanded || hidden > 0) && (
        <div className="detail-rows-actions">
          {canExpand && (
            <button
              type="button"
              className="detail-rows-toggle"
              aria-expanded={expanded}
              aria-controls={tableId}
              onClick={() => setLimit(nextDetailRowLimit(effectiveLimit, items.length))}
            >
              {t('platformDetail.expandRows', { count: addedRows })}
            </button>
          )}
          {expanded && (
            <button
              type="button"
              className="detail-rows-toggle"
              aria-expanded={expanded}
              aria-controls={tableId}
              onClick={() => setLimit(DEFAULT_DETAIL_ROWS)}
            >
              {t('platformDetail.collapseRows')}
            </button>
          )}
          {hidden > 0 && !canExpand && (
            <p className="detail-rows-hint">
              {t('platformDetail.maxRows', { max: MAX_DETAIL_ROWS, count: hidden })}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Per-platform detail view for one result row. Shows a fixed four-column
 * projection of renderer-local `QueryResult.rawItems` (no IPC, offline);
 * the full raw rows remain available to the archive form and resultsJson.
 */
export function PlatformDetailPanel({ id, catalogNumber, results, smartSearchSites = [] }: PlatformDetailPanelProps) {
  const { t } = useI18n()
  const tabs = getPlatformTabs(results)
  const [activePlatform, setActivePlatform] = useState<Platform | null>(null)
  const [nativeViewOpen, setNativeViewOpen] = useState(false)
  const [fallbackOpen, setFallbackOpen] = useState(false)
  // Derive every render so progress-driven tab-set changes can never leave a
  // stale or empty selection (no effect-based syncing).
  const effectivePlatform = activePlatform && tabs.includes(activePlatform) ? activePlatform : (tabs[0] ?? null)
  const activeItems = effectivePlatform
    ? results.find(r => r.platform === effectivePlatform && r.rawItems && r.rawItems.length > 0)?.rawItems ?? []
    : []
  const links = effectivePlatform
    ? platformListLinks(effectivePlatform, catalogNumber, results, smartSearchSites)
    : []
  // The native view is only meaningful while the 淘宝 tab is active.
  const nativeViewVisible = nativeViewOpen && !fallbackOpen && effectivePlatform === 'taobao'
  const fallbackVisible = fallbackOpen && effectivePlatform === 'taobao'
  // Stable identities keep the dialog's bounds effect from re-arming on every
  // progress-driven parent render.
  // A progress-driven tab change must not leave a stale overlay behind or
  // let a previously closed one reappear on its own.
  useEffect(() => {
    setNativeViewOpen(false)
    setFallbackOpen(false)
  }, [effectivePlatform])
  const closeNativeView = useCallback(() => setNativeViewOpen(false), [])
  const closeFallback = useCallback(() => setFallbackOpen(false), [])
  const onUnavailable = useCallback(() => {
    setNativeViewOpen(false)
    setFallbackOpen(true)
  }, [])

  return (
    <section id={id} role="region" aria-label={t('platformDetail.toggle')} className="platform-detail-panel">
      <div className="platform-detail-header">{t('platformDetail.catalog', { catalog: catalogNumber })}</div>
      {!effectivePlatform ? (
        <p className="platform-detail-empty">{t('platformDetail.empty')}</p>
      ) : (
        <>
          <div className="platform-detail-tabs" role="tablist" aria-label={t('platformDetail.toggle')}>
            {tabs.map(platform => {
              const selected = platform === effectivePlatform
              return (
                <button
                  key={platform}
                  type="button"
                  role="tab"
                  id={`${id}-tab-${platform}`}
                  aria-selected={selected}
                  aria-controls={`${id}-panel`}
                  tabIndex={0}
                  className={`platform-detail-tab ${selected ? 'active' : ''}`}
                  onClick={() => {
                    setActivePlatform(platform)
                    setNativeViewOpen(false)
                    setFallbackOpen(false)
                  }}
                >
                  {platformLabel(platform)}
                </button>
              )
            })}
          </div>
          <PlatformListLinks
            links={links}
            onNativeView={() => {
              setFallbackOpen(false)
              setNativeViewOpen(true)
            }}
          />
          <PlatformTable
            key={`${effectivePlatform}:${activeItems.length}:${String(activeItems[0]?.title ?? activeItems[0]?.name ?? '')}`}
            platform={effectivePlatform}
            items={activeItems}
            panelId={id}
          />
        </>
      )}
      {nativeViewVisible && (
        <TaobaoListDialog
          catalogNumber={catalogNumber}
          onClose={closeNativeView}
          onUnavailable={onUnavailable}
        />
      )}
      {fallbackVisible && (
        <TaobaoListFallback
          catalogNumber={catalogNumber}
          items={taobaoListFallbackItems(results)}
          onClose={closeFallback}
          onOpenExternal={openExternalLink}
        />
      )}
    </section>
  )
}

import { useEffect, useRef, useState } from 'react'
import type { Platform } from './electron-api'
import { PLATFORMS, platformLabel } from '../../shared/platforms'
import {
  filterAllowedPlatforms,
  searchSourceUnavailableReason,
  type GateSettings,
  type SearchSourceUnavailableReason
} from '../../shared/search-sources'
import { useI18n } from './i18n'
import type { TranslationKey } from './i18n'

/** Apify-backed sources are billed per run, so they get a visible hint. */
const PAID_PLATFORMS: Platform[] = ['xianyu']
/** Taobao uses the local Taobao session instead of a paid cloud actor. */
const SESSION_PLATFORMS: Platform[] = ['taobao']

const GATE_REASON_KEYS: Record<SearchSourceUnavailableReason, TranslationKey> = {
  discogs_no_token: 'searchSources.reason.discogsToken',
  ebay_no_credentials: 'searchSources.reason.ebayCredentials',
  smart_no_api: 'searchSources.reason.smartConfig',
  smart_no_sites: 'searchSources.reason.smartSite',
  proxy_disabled: 'searchSources.reason.proxy'
}

/** Short badge text; the full explanation lives in the `title` above. */
const GATE_BADGE_KEYS: Record<SearchSourceUnavailableReason, TranslationKey> = {
  discogs_no_token: 'searchSources.badge.credentials',
  ebay_no_credentials: 'searchSources.badge.credentials',
  smart_no_api: 'searchSources.gated',
  smart_no_sites: 'searchSources.gated',
  proxy_disabled: 'searchSources.gated'
}

interface SearchSourceSelectProps {
  selected: Platform[]
  onChange: (platforms: Platform[]) => void
  /** Only means "a search is running"; per-source gating uses gateSettings. */
  disabled: boolean
  /** Gate inputs (LLM/proxy switches and API credentials), shared with the main-process gate. */
  gateSettings: GateSettings
}

/**
 * Search-page source picker. Replaces the old standard/deep mode selector:
 * whatever is checked here is exactly what the next search queries, minus the
 * sources that are currently unavailable.
 */
export function SearchSourceSelect({ selected, onChange, disabled, gateSettings }: SearchSourceSelectProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [dropUp, setDropUp] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  const reasonFor = (platform: Platform) => searchSourceUnavailableReason(platform, gateSettings)
  // Show the number of channels that will actually be queried.
  const activeCount = filterAllowedPlatforms(selected, gateSettings).length

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  const toggleOpen = () => {
    // The picker sits low in the left panel; on short windows the downward
    // popover would clip its last options, so flip it above the trigger.
    if (!open && rootRef.current) {
      const spaceBelow = window.innerHeight - rootRef.current.getBoundingClientRect().bottom - 12
      setDropUp(spaceBelow < 320)
    }
    setOpen(prev => !prev)
  }

  const toggle = (platform: Platform) => {
    if (reasonFor(platform)) return
    // Keep the canonical PLATFORMS order so results / progress stay aligned.
    const next = selected.includes(platform)
      ? selected.filter(p => p !== platform)
      : PLATFORMS.filter(p => p === platform || selected.includes(p))
    onChange(next)
  }

  return (
    <div className="search-source-selector" ref={rootRef}>
      <label className="search-source-label" htmlFor="search-source-trigger">
        {t('input.searchSources')}
      </label>
      <button
        id="search-source-trigger"
        type="button"
        className={`search-source-trigger ${open ? 'open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggleOpen}
        disabled={disabled}
      >
        <span className="search-source-summary">
          {activeCount > 0
            ? t('searchSources.selected', { count: activeCount })
            : t('searchSources.empty')}
        </span>
        <svg className="search-source-chevron" width="16" height="16" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && !disabled && (
        <div className={`search-source-popover ${dropUp ? 'drop-up' : ''}`} role="listbox" aria-multiselectable="true" aria-label={t('input.searchSources')}>
          <div className="search-source-tools">
            <button
              type="button"
              onClick={() => onChange(PLATFORMS.filter(p => !reasonFor(p) || selected.includes(p)))}
            >
              {t('searchSources.selectAll')}
            </button>
            <button type="button" onClick={() => onChange([])}>
              {t('searchSources.clear')}
            </button>
          </div>
          <div className="search-source-options">
            {PLATFORMS.map(platform => {
              const reason = reasonFor(platform)
              return (
                <label
                  key={platform}
                  className={`search-source-option ${reason ? 'search-source-option--gated' : ''}`}
                  role="option"
                  aria-selected={selected.includes(platform)}
                  aria-disabled={!!reason}
                >
                  <input
                    type="checkbox"
                    checked={selected.includes(platform)}
                    disabled={!!reason}
                    onChange={() => toggle(platform)}
                  />
                  <span className="search-source-option-name">{platformLabel(platform)}</span>
                  {reason && (
                    <span className="search-source-gated" title={t(GATE_REASON_KEYS[reason])}>
                      {t(GATE_BADGE_KEYS[reason])}
                    </span>
                  )}
                  {PAID_PLATFORMS.includes(platform) && (
                    <span className="search-source-paid" title={t('searchSources.paidHint')}>
                      {t('searchSources.paid')}
                    </span>
                  )}
                  {SESSION_PLATFORMS.includes(platform) && (
                    <span className="search-source-local" title={t('searchSources.localHint')}>
                      {t('searchSources.local')}
                    </span>
                  )}
                </label>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

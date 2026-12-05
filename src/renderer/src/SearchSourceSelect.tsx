import { useEffect, useRef, useState } from 'react'
import type { Platform } from './electron-api'
import { PLATFORMS, platformLabel } from '../../shared/platforms'
import { useI18n } from './i18n'

/** Sources billed per call, so they get a visible hint in the picker. */
const PAID_PLATFORMS: Platform[] = ['xianyu', 'taobao', 'yuanbao']

interface SearchSourceSelectProps {
  selected: Platform[]
  onChange: (platforms: Platform[]) => void
  disabled: boolean
}

/**
 * Search-page source picker. Replaces the old standard/deep mode selector:
 * whatever is checked here is exactly what the next search queries.
 */
export function SearchSourceSelect({ selected, onChange, disabled }: SearchSourceSelectProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [dropUp, setDropUp] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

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
          {selected.length > 0
            ? t('searchSources.selected', { count: selected.length })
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
            <button type="button" onClick={() => onChange([...PLATFORMS])}>
              {t('searchSources.selectAll')}
            </button>
            <button type="button" onClick={() => onChange([])}>
              {t('searchSources.clear')}
            </button>
          </div>
          <div className="search-source-options">
            {PLATFORMS.map(platform => (
              <label key={platform} className="search-source-option" role="option" aria-selected={selected.includes(platform)}>
                <input
                  type="checkbox"
                  checked={selected.includes(platform)}
                  onChange={() => toggle(platform)}
                />
                <span className="search-source-option-name">{platformLabel(platform)}</span>
                {PAID_PLATFORMS.includes(platform) && (
                  <span className="search-source-paid" title={t('searchSources.paidHint')}>
                    {t('searchSources.paid')}
                  </span>
                )}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

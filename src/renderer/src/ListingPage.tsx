import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArchivedListing, DisplayCurrency, ListingAccount, ListingBrowserState } from './electron-api'
import { discogsReleaseUrl, emptyBrowserState, listingMatchesQuery } from '../../shared/listing'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'
import { LISTING_PLATFORM_LABEL_KEYS } from './listingPlatform'
import { AccountManager } from './AccountManager'
import { ListingBrowserBar } from './ListingBrowserBar'
import { ListingDetailDrawer } from './ListingDetailDrawer'
import './Listing.css'

interface ArchiveState {
  kind: 'loading' | 'ok' | 'unconfigured' | 'error'
  items: ArchivedListing[]
  message?: string
}

interface Notice {
  text: string
  ok: boolean
}

function ListingCover({ url }: { url: string | null }) {
  const { imageData } = useCoverImage(url, { size: 64, lazy: true })
  return (
    <div className="listing-cover-cell">
      {imageData
        ? <img src={imageData} alt="" />
        : <span className="listing-cover-fallback">—</span>}
    </div>
  )
}

export function ListingPage() {
  const { t } = useI18n()
  const [archive, setArchive] = useState<ArchiveState>({ kind: 'loading', items: [] })
  const [query, setQuery] = useState('')
  const [accounts, setAccounts] = useState<ListingAccount[]>([])
  const [selected, setSelected] = useState<ArchivedListing | null>(null)
  const [activeAccount, setActiveAccount] = useState<ListingAccount | null>(null)
  const [showPicker, setShowPicker] = useState(false)
  const [showAccounts, setShowAccounts] = useState(false)
  const [browser, setBrowser] = useState<ListingBrowserState>(emptyBrowserState())
  const [currency, setCurrency] = useState<DisplayCurrency>('CNY')
  const [rate, setRate] = useState<number | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const viewSlotRef = useRef<HTMLDivElement>(null)

  const showNotice = useCallback((text: string, ok: boolean) => {
    setNotice({ text, ok })
    setTimeout(() => setNotice(null), 3000)
  }, [])

  const loadArchive = useCallback(async () => {
    setArchive({ kind: 'loading', items: [] })
    try {
      const result = await window.electronAPI.listListingArchive()
      if (result.status === 'ok') setArchive({ kind: 'ok', items: result.items })
      else if (result.status === 'unconfigured') {
        setArchive({ kind: 'unconfigured', items: [], message: result.message })
      } else {
        setArchive({ kind: 'error', items: [], message: result.message })
      }
    } catch (err) {
      setArchive({ kind: 'error', items: [], message: err instanceof Error ? err.message : String(err) })
    }
  }, [])

  useEffect(() => {
    void loadArchive()
  }, [loadArchive])

  useEffect(() => {
    void window.electronAPI.getListingAccounts().then(setAccounts).catch(() => {})
    void window.electronAPI.getUsdToDisplayRate('CNY').then(setRate).catch(() => {})
    void window.electronAPI.getSetting('displayCurrency')
      .then(value => setCurrency(value === 'CNY' ? 'CNY' : 'USD'))
      .catch(() => {})
  }, [])

  useEffect(() => {
    return window.electronAPI.receive('listing:tabs', (...args: unknown[]) => {
      const state = args[0] as ListingBrowserState | undefined
      if (state) setBrowser(state)
    })
  }, [])

  /** Keep the native WebContentsView aligned with its DOM placeholder. */
  useEffect(() => {
    const element = viewSlotRef.current
    if (!element || !browser.open) return
    const send = () => {
      const rect = element.getBoundingClientRect()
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

  const filtered = useMemo(
    () => archive.items.filter(item => listingMatchesQuery(item, query)),
    [archive.items, query]
  )

  const handleSelect = useCallback((item: ArchivedListing) => {
    setSelected(item)
    setShowPicker(true)
  }, [])

  const openAccount = useCallback(async (account: ListingAccount) => {
    setShowPicker(false)
    setActiveAccount(account)
    // Discogs has no generic publish form: open the exact release page so the
    // user can click "Sell a copy" there.
    const releaseUrl = account.platform === 'discogs' && selected
      ? discogsReleaseUrl(selected)
      : null
    if (account.platform === 'discogs' && selected && !releaseUrl) {
      showNotice(t('listing.discogs.noRelease'), true)
    }
    try {
      const state = await window.electronAPI.openListingBrowser(account.id, releaseUrl ?? undefined)
      setBrowser(state)
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), false)
    }
  }, [selected, showNotice, t])

  const backToList = useCallback(async () => {
    await window.electronAPI.closeListingBrowser().catch(() => {})
    setSelected(null)
    setShowPicker(false)
    setActiveAccount(null)
  }, [])

  const saveAccounts = useCallback(async (next: ListingAccount[]) => {
    const saved = await window.electronAPI.setListingAccounts(next)
    setAccounts(saved)
    showNotice(t('listing.accounts.saved'), true)
  }, [showNotice, t])

  const handleCurrencyChange = useCallback((next: DisplayCurrency) => {
    setCurrency(next)
    void window.electronAPI.setSetting('displayCurrency', next).catch(() => {})
  }, [])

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
        <span className="listing-count">{t('listing.count', { count: filtered.length })}</span>
        <button type="button" onClick={() => void loadArchive()}>{t('listing.refresh')}</button>
        <button type="button" onClick={() => setShowAccounts(true)}>{t('listing.manageAccounts')}</button>
      </div>

      <div className="listing-body">
        {selected ? (
          <div className="listing-workspace">
            <div className="listing-workspace-left">
              <button type="button" className="listing-back" onClick={() => void backToList()}>
                ← {t('listing.backToList')}
              </button>
              {showPicker && (
                <div className="listing-account-picker">
                  <h4>{t('listing.selectAccount')}</h4>
                  {accounts.length === 0 ? (
                    <p>{t('listing.noAccounts')}</p>
                  ) : (
                    <div className="listing-account-options">
                      {accounts.map(account => (
                        <button key={account.id} type="button" onClick={() => void openAccount(account)}>
                          <span className="listing-platform-pill">
                            {t(LISTING_PLATFORM_LABEL_KEYS[account.platform])}
                          </span>
                          {account.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <ListingDetailDrawer
                item={selected}
                currency={currency}
                rate={rate}
                onCurrencyChange={handleCurrencyChange}
                onNotice={showNotice}
              />
            </div>

            <div className="listing-workspace-right">
              <ListingBrowserBar state={browser} onClose={() => void backToList()} />
              <div className="listing-view-slot" ref={viewSlotRef}>
                {!browser.open && <span className="listing-view-placeholder">{t('listing.browser.empty')}</span>}
              </div>
              {activeAccount && browser.open && (
                <div className="listing-active-account">{activeAccount.label}</div>
              )}
            </div>
          </div>
        ) : (
          <div className="listing-list">
            {archive.kind === 'loading' && <p className="listing-state-text">{t('listing.loading')}</p>}
            {archive.kind === 'unconfigured' && (
              <div className="listing-state-box">
                <p>{archive.message || t('listing.unconfigured')}</p>
              </div>
            )}
            {archive.kind === 'error' && (
              <div className="listing-state-box error">
                <p>{t('listing.loadFailed', { message: archive.message || '' })}</p>
                <button type="button" onClick={() => void loadArchive()}>{t('listing.retry')}</button>
              </div>
            )}
            {archive.kind === 'ok' && filtered.length === 0 && (
              <p className="listing-state-text">{t('listing.empty')}</p>
            )}
            {archive.kind === 'ok' && filtered.map(item => (
              <div className="listing-row" key={item.catalogNumber}>
                <ListingCover url={item.coverUrl} />
                <div className="listing-row-main">
                  <strong>{item.name || item.catalogNumber}</strong>
                  <span>{item.catalogNumber}{item.artist ? ` — ${item.artist}` : ''}</span>
                </div>
                <span className={`listing-row-status status-${item.status ?? 'none'}`}>{item.status || '—'}</span>
                <button type="button" className="listing-publish-btn" onClick={() => handleSelect(item)}>
                  {t('listing.publish')}
                </button>
              </div>
            ))}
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
      {notice && <div className={`listing-toast ${notice.ok ? '' : 'error'}`}>{notice.text}</div>}
    </div>
  )
}

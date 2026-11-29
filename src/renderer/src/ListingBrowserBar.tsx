import { useEffect, useState } from 'react'
import type { ListingBrowserState, ListingNavigateAction } from './electron-api'
import { useI18n } from './i18n'

interface ListingBrowserBarProps {
  state: ListingBrowserState
  onClose: () => void
}

/** Browser chrome for the right-hand drawer: tabs + back/forward/reload/address. */
export function ListingBrowserBar({ state, onClose }: ListingBrowserBarProps) {
  const { t } = useI18n()
  const [address, setAddress] = useState(state.address)

  useEffect(() => {
    setAddress(state.address)
  }, [state.address])

  const run = (action: ListingNavigateAction, value?: string) => {
    void window.electronAPI.navigateListing(action, value).catch(() => {})
  }

  const activate = (tabId: string) => {
    void window.electronAPI.activateListingTab(tabId).catch(() => {})
  }

  const closeTab = (tabId: string) => {
    void window.electronAPI.closeListingTab(tabId).catch(() => {})
  }

  const newTab = () => {
    void window.electronAPI.newListingTab(state.accountId ?? '').catch(() => {})
  }

  return (
    <div className="listing-browser-bar">
      <div className="listing-tabbar">
        <span className="listing-account-badge">{state.accountLabel || t('tab.listing')}</span>
        {state.tabs.map(tab => (
          <div
            key={tab.tabId}
            className={`listing-tab ${tab.tabId === state.activeTabId ? 'active' : ''}`}
          >
            <button
              type="button"
              className="listing-tab-label"
              title={tab.url}
              onClick={() => activate(tab.tabId)}
            >
              {tab.title || tab.url || t('listing.browser.newTab')}
            </button>
            <button
              type="button"
              className="listing-tab-close"
              title={t('listing.browser.closeTab')}
              aria-label={t('listing.browser.closeTab')}
              onClick={() => closeTab(tab.tabId)}
            >
              ×
            </button>
          </div>
        ))}
        <button type="button" className="listing-new-tab" onClick={newTab}>
          {t('listing.browser.newTab')}
        </button>
        <button type="button" className="listing-drawer-close" onClick={onClose}>
          {t('listing.backToList')}
        </button>
      </div>

      <div className="listing-navbar">
        <button type="button" disabled={!state.canGoBack} onClick={() => run('back')}>
          {t('listing.browser.back')}
        </button>
        <button type="button" disabled={!state.canGoForward} onClick={() => run('forward')}>
          {t('listing.browser.forward')}
        </button>
        <button type="button" onClick={() => run('reload')}>
          {t('listing.browser.reload')}
        </button>
        <input
          type="text"
          value={address}
          placeholder={t('listing.browser.addressPlaceholder')}
          onChange={event => setAddress(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') run('go', address)
          }}
        />
        <button type="button" onClick={() => run('go', address)}>
          {t('listing.browser.open')}
        </button>
      </div>

      {state.error && (
        <div className="listing-browser-error">
          {t('listing.browser.blocked', { message: state.error })}
        </div>
      )}
    </div>
  )
}

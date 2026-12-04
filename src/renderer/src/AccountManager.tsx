import { useEffect, useState } from 'react'
import type { ListingAccount, ListingPlatform } from './electron-api'
import { DEFAULT_PUBLISH_URL, isAllowedListingUrl, sanitizeAccountId } from '../../shared/listing'
import { useI18n } from './i18n'
import { LISTING_PLATFORMS, LISTING_PLATFORM_LABEL_KEYS } from './listingPlatform'

interface AccountManagerProps {
  accounts: ListingAccount[]
  onSave: (accounts: ListingAccount[]) => Promise<void>
  onClose: () => void
}

/** Add / edit seller accounts. No passwords: login lives in session partitions. */
export function AccountManager({ accounts, onSave, onClose }: AccountManagerProps) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<ListingAccount[]>(accounts)
  const [platform, setPlatform] = useState<ListingPlatform>('taobao')
  const [label, setLabel] = useState('')
  const [publishUrl, setPublishUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editLabel, setEditLabel] = useState('')
  const [editUrl, setEditUrl] = useState('')

  // This component is only mounted while the dialog is open. Escape is the
  // keyboard equivalent of the × / 关闭 buttons; overlay clicks are ignored.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const add = () => {
    const id = sanitizeAccountId(
      `${platform}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    )
    if (!id) return
    setDraft(previous => [
      ...previous,
      {
        id,
        platform,
        label: label.trim() || id,
        publishUrl: publishUrl.trim() || DEFAULT_PUBLISH_URL[platform]
      }
    ])
    setLabel('')
    setPublishUrl('')
  }

  const remove = (id: string) => {
    setDraft(previous => previous.filter(account => account.id !== id))
    if (editingId === id) setEditingId(null)
  }

  const startEdit = (account: ListingAccount) => {
    setEditingId(account.id)
    setEditLabel(account.label)
    setEditUrl(account.publishUrl)
    setNotice('')
  }

  /**
   * Only the alias and the publish URL are editable: the id owns the login
   * session partition and the platform decides its default entry point.
   */
  const saveEdit = (account: ListingAccount) => {
    const nextUrl = editUrl.trim() || DEFAULT_PUBLISH_URL[account.platform]
    if (!isAllowedListingUrl(nextUrl)) {
      setNotice(t('listing.accounts.invalidUrl'))
      return
    }
    setDraft(previous => previous.map(entry => entry.id === account.id
      ? { ...entry, label: editLabel.trim() || entry.id, publishUrl: nextUrl }
      : entry))
    setEditingId(null)
    setNotice('')
  }

  const clearSession = async (id: string) => {
    await window.electronAPI.clearListingSession(id)
    setNotice(t('listing.accounts.sessionCleared'))
  }

  const save = async () => {
    setBusy(true)
    try {
      await onSave(draft)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="listing-modal-overlay">
      <div className="listing-modal">
        <div className="listing-modal-head">
          <h3>{t('listing.accounts.title')}</h3>
          <button type="button" onClick={onClose} aria-label={t('listing.accounts.close')}>×</button>
        </div>
        <p className="listing-modal-desc">{t('listing.accounts.desc')}</p>

        <div className="listing-account-list">
          {draft.length === 0 && <div className="listing-account-empty">{t('listing.accounts.empty')}</div>}
          {draft.map(account => (
            <div key={account.id} className="listing-account-row">
              <span className="listing-platform-pill">
                {t(LISTING_PLATFORM_LABEL_KEYS[account.platform])}
              </span>
              {editingId === account.id ? (
                <div className="listing-account-edit">
                  <label>
                    {t('listing.accounts.label')}
                    <input
                      type="text"
                      value={editLabel}
                      onChange={event => setEditLabel(event.target.value)}
                    />
                  </label>
                  <label>
                    {t('listing.accounts.publishUrl')}
                    <input
                      type="text"
                      value={editUrl}
                      onChange={event => setEditUrl(event.target.value)}
                    />
                  </label>
                  <div className="listing-account-edit-actions">
                    <button type="button" onClick={() => saveEdit(account)}>{t('listing.accounts.saveEdit')}</button>
                    <button type="button" onClick={() => setEditingId(null)}>{t('listing.accounts.cancelEdit')}</button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="listing-account-info">
                    <strong>{account.label}</strong>
                    <span title={account.publishUrl}>{account.publishUrl}</span>
                  </div>
                  <button type="button" onClick={() => startEdit(account)}>{t('listing.accounts.edit')}</button>
                  <button type="button" onClick={() => void clearSession(account.id)}>
                    {t('listing.accounts.clearSession')}
                  </button>
                  <button type="button" className="danger" onClick={() => remove(account.id)}>
                    {t('listing.accounts.delete')}
                  </button>
                </>
              )}
            </div>
          ))}
        </div>

        <div className="listing-account-form">
          <label>
            {t('listing.accounts.platform')}
            <select value={platform} onChange={event => setPlatform(event.target.value as ListingPlatform)}>
              {LISTING_PLATFORMS.map(value => (
                <option key={value} value={value}>{t(LISTING_PLATFORM_LABEL_KEYS[value])}</option>
              ))}
            </select>
          </label>
          <label>
            {t('listing.accounts.label')}
            <input type="text" value={label} onChange={event => setLabel(event.target.value)} placeholder="例如：淘宝主店" />
          </label>
          <label>
            {t('listing.accounts.publishUrl')}
            <input
              type="text"
              value={publishUrl}
              onChange={event => setPublishUrl(event.target.value)}
              placeholder={DEFAULT_PUBLISH_URL[platform]}
            />
          </label>
          <button type="button" onClick={add}>{t('listing.accounts.add')}</button>
        </div>

        {notice && <div className="listing-modal-notice">{notice}</div>}

        <div className="listing-modal-footer">
          <button type="button" onClick={onClose}>{t('listing.accounts.close')}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
            {t('listing.accounts.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

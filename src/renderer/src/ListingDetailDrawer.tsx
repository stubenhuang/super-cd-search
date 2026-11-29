import { useCallback, useMemo } from 'react'
import type { ArchivedListing, DisplayCurrency } from './electron-api'
import { DETAIL_KEYS } from '../../shared/details'
import {
  buildListingDetailText,
  buildListingImageUrls,
  buildListingPriceLines,
  buildListingPriceText,
  buildListingTitleText
} from '../../shared/listing-copy'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'

interface ListingDetailDrawerProps {
  item: ArchivedListing
  currency: DisplayCurrency
  rate: number | null
  busyListed: boolean
  onSetListed: (listed: boolean) => void
  onCurrencyChange: (currency: DisplayCurrency) => void
  onNotice: (text: string, ok: boolean) => void
}

const DETAIL_LABEL_KEYS = {
  label: 'detail.label',
  format: 'detail.format',
  country: 'detail.country',
  released: 'detail.released',
  genre: 'detail.genre'
} as const

interface ListingImageThumbProps {
  url: string
  name: string
  onCopy: (url: string) => void
  onSave: (url: string, name: string) => void
}

/** A real thumbnail instead of a URL string; actions appear on hover. */
function ListingImageThumb({ url, name, onCopy, onSave }: ListingImageThumbProps) {
  const { t } = useI18n()
  const { containerRef, imageData, error } = useCoverImage(url, { size: 240, lazy: true })

  return (
    <li className="listing-image-thumb">
      <div className="listing-image-thumb-inner" ref={containerRef}>
        {imageData
          ? <img src={imageData} alt="" />
          : <div className="listing-image-placeholder">{error ? '—' : ''}</div>}
      </div>
      <div className="listing-image-overlay">
        <button type="button" title={t('listing.detail.copyImage')} onClick={() => onCopy(url)}>
          {t('listing.detail.copyImage')}
        </button>
        <button type="button" title={t('listing.detail.saveImage')} onClick={() => onSave(url, name)}>
          {t('listing.detail.saveImage')}
        </button>
      </div>
    </li>
  )
}

/** Left-hand panel: everything needed to paste into a marketplace publish form. */
export function ListingDetailDrawer({
  item,
  currency,
  rate,
  busyListed,
  onSetListed,
  onCurrencyChange,
  onNotice
}: ListingDetailDrawerProps) {
  const { t } = useI18n()
  const { imageData } = useCoverImage(item.coverUrl, { size: 320 })

  const titleText = useMemo(() => buildListingTitleText(item), [item])
  const detailText = useMemo(
    () => buildListingDetailText({ item, currency, rate }),
    [item, currency, rate]
  )
  const priceText = useMemo(
    () => buildListingPriceText({ item, currency, rate }),
    [item, currency, rate]
  )
  const priceLines = useMemo(
    () => buildListingPriceLines(item.results, currency, rate),
    [item.results, currency, rate]
  )
  const imageUrls = useMemo(() => buildListingImageUrls(item), [item])

  const copy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    onNotice(t('listing.detail.copied'), true)
  }, [onNotice, t])

  const copyImage = useCallback(async (url: string) => {
    const result = await window.electronAPI.copyListingImage(url)
    onNotice(
      result.ok ? t('listing.detail.copied') : t('listing.detail.failed', { message: result.message || '' }),
      result.ok
    )
  }, [onNotice, t])

  const saveImage = useCallback(async (url: string, name: string) => {
    const result = await window.electronAPI.saveListingImage(url, name)
    onNotice(
      result.ok ? t('listing.detail.copied') : t('listing.detail.failed', { message: result.message || '' }),
      result.ok
    )
  }, [onNotice, t])

  return (
    <section className="listing-detail" aria-label={t('listing.detail.title')}>
      <div className="listing-detail-head">
        <h3>{t('listing.detail.title')}</h3>
        <span className="listing-detail-catalog">{item.catalogNumber}</span>
      </div>

      <div className="listing-listed-actions">
        <button
          type="button"
          className={item.listed ? 'listed' : 'primary'}
          disabled={busyListed}
          onClick={() => onSetListed(!item.listed)}
        >
          {item.listed ? t('listing.listed.undo') : t('listing.listed.mark')}
        </button>
        {item.listed && <span className="listing-listed-tag">{t('listing.listed.badge')}</span>}
      </div>

      <div className="listing-detail-hero">
        <div className="listing-detail-cover">
          {imageData ? <img src={imageData} alt={item.name || item.catalogNumber} /> : <div className="listing-cover-placeholder" />}
        </div>
        <div className="listing-detail-identity">
          <strong>{item.name || item.catalogNumber}</strong>
          {item.artist && <span>{item.artist}</span>}
        </div>
      </div>

      <div className="listing-copy-actions">
        <button type="button" onClick={() => void copy(titleText)}>{t('listing.detail.copyTitle')}</button>
        <button type="button" onClick={() => void copy(detailText)}>{t('listing.detail.copyDetail')}</button>
        <button type="button" onClick={() => void copy(priceText)}>{t('listing.detail.copyPrice')}</button>
      </div>

      <h4>{t('listing.detail.fields')}</h4>
      <div className="listing-detail-fields">
        {DETAIL_KEYS.map(key => (
          <div key={key} className="listing-detail-field">
            <span>{t(DETAIL_LABEL_KEYS[key])}</span>
            <span className={item.details[key] ? '' : 'missing'}>{item.details[key] || '—'}</span>
          </div>
        ))}
      </div>

      <div className="listing-detail-section-head">
        <h4>{t('listing.detail.price')}</h4>
        <div className="listing-currency-toggle">
          <button
            type="button"
            className={currency === 'USD' ? 'active' : ''}
            onClick={() => onCurrencyChange('USD')}
          >
            USD
          </button>
          <button
            type="button"
            className={currency === 'CNY' ? 'active' : ''}
            onClick={() => onCurrencyChange('CNY')}
          >
            CNY
          </button>
        </div>
      </div>
      {priceLines.length === 0 ? (
        <p className="listing-detail-empty">{t('listing.detail.noPrice')}</p>
      ) : (
        <ul className="listing-price-list">
          {priceLines.map(line => (
            <li key={line.platform}>
              <button type="button" onClick={() => void copy(line.text)} title={t('listing.detail.copyPrice')}>
                {line.label}<span>{line.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <h4>{t('listing.detail.images')}</h4>
      {imageUrls.length === 0 ? (
        <p className="listing-detail-empty">{t('listing.detail.noImage')}</p>
      ) : (
        <ul className="listing-image-list">
          {imageUrls.map((url, index) => (
            <ListingImageThumb
              key={url}
              url={url}
              name={`${item.catalogNumber}-${index + 1}.jpg`}
              onCopy={url => void copyImage(url)}
              onSave={(target, name) => void saveImage(target, name)}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

import { useCallback, useMemo } from 'react'
import type { ArchivedListing } from './electron-api'
import { DETAIL_KEYS, DETAIL_TEXT_MISSING } from '../../shared/details'
import { formatListingQuantity } from '../../shared/listing'
import {
  buildListingCopyValue,
  buildListingDetailText,
  buildListingReferencePrices,
  buildListingTitleText
} from '../../shared/listing-copy'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'

interface ListingDetailDrawerProps {
  item: ArchivedListing
  busyListed: boolean
  /** The full row is still being read, or its read failed. */
  loading?: boolean
  degraded?: boolean
  onRetryDetail?: () => void
  onSetListed: (listed: boolean) => void
  onNotice: (text: string, ok: boolean) => void
}

const DETAIL_LABEL_KEYS = {
  label: 'detail.label',
  format: 'detail.format',
  country: 'detail.country',
  released: 'detail.released',
  genre: 'detail.genre'
} as const

/** The two manual reference prices, always shown as fixed rows. */
const PRICE_LABEL_KEYS = {
  domestic: 'listing.detail.priceCNY',
  international: 'listing.detail.priceUSD'
} as const

/** Left-hand panel: everything needed to paste into a marketplace publish form. */
export function ListingDetailDrawer({
  item,
  busyListed,
  loading = false,
  degraded = false,
  onRetryDetail,
  onSetListed,
  onNotice
}: ListingDetailDrawerProps) {
  const { t } = useI18n()
  const { imageData } = useCoverImage(item.coverUrl, {
    size: 320,
    attachmentToken: item.coverFileToken
  })

  const titleText = useMemo(() => buildListingTitleText(item), [item])
  // The shared copy helpers only read `item` now; currency/rate remain required
  // by ListingCopyContext, so fixed placeholders keep the context well-typed.
  const detailText = useMemo(
    () => buildListingDetailText({ item, currency: 'CNY', rate: null }),
    [item]
  )
  const prices = useMemo(() => buildListingReferencePrices(item), [item])
  const quantityText = formatListingQuantity(item.quantity)

  const copy = useCallback(async (text: string) => {
    // Never copy placeholder detail values while the real row is missing.
    if (degraded) {
      onNotice(t('listing.detail.loading'), false)
      return
    }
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
  }, [degraded, onNotice, t])

  /** Clickable rows copy their bare value; an empty cell shows a hint instead. */
  const copyValue = useCallback((value: string | null) => {
    if (value === null) {
      onNotice(t('listing.detail.empty'), false)
      return
    }
    void copy(value)
  }, [copy, onNotice, t])

  const copyHint = t('listing.detail.clickToCopy')

  return (
    <section className="listing-detail" aria-label={t('listing.detail.title')}>
      <div className="listing-detail-head">
        <h3>{t('listing.detail.title')}</h3>
        <span className="listing-detail-catalog">{item.catalogNumber}</span>
      </div>

      {(loading || degraded) && (
        <div className={`listing-detail-status ${degraded ? 'error' : ''}`} aria-live="polite">
          <span>{degraded ? t('listing.detail.unavailable') : t('listing.detail.loading')}</span>
          {degraded && onRetryDetail && (
            <button type="button" onClick={onRetryDetail}>{t('listing.retry')}</button>
          )}
        </div>
      )}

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
        <button type="button" disabled={degraded} onClick={() => void copy(titleText)}>{t('listing.detail.copyTitle')}</button>
        <button type="button" disabled={degraded} onClick={() => void copy(detailText)}>{t('listing.detail.copyDetail')}</button>
      </div>

      <h4>{t('listing.detail.fields')}</h4>
      <div className="listing-detail-fields">
        <div className="listing-detail-field">
          <span>{t('archive.condition')}</span>
          <span className={item.condition ? '' : 'missing'}>{item.condition || DETAIL_TEXT_MISSING}</span>
        </div>
        {DETAIL_KEYS.map(key => (
          <div key={key} className="listing-detail-field">
            <span>{t(DETAIL_LABEL_KEYS[key])}</span>
            <span className={item.details[key] ? '' : 'missing'}>
              {item.details[key] || DETAIL_TEXT_MISSING}
            </span>
          </div>
        ))}
        <button
          type="button"
          className="listing-detail-field listing-copy-row"
          title={copyHint}
          aria-label={`${t('archive.stockLocation')} ${copyHint}`}
          onClick={() => copyValue(buildListingCopyValue(item, 'stockLocation'))}
        >
          <span>{t('archive.stockLocation')}</span>
          <span className={item.stockLocation ? '' : 'missing'}>
            {item.stockLocation || DETAIL_TEXT_MISSING}
          </span>
        </button>
        <div className="listing-detail-field listing-quantity-row">
          <span>{t('archive.quantity')}</span>
          <span className={quantityText === null ? 'missing' : ''}>
            {quantityText ?? DETAIL_TEXT_MISSING}
          </span>
        </div>
      </div>

      <h4>{t('listing.detail.price')}</h4>
      <div className="listing-price-list">
        {prices.map(price => (
          <button
            key={price.key}
            type="button"
            className="listing-price-row listing-copy-row"
            title={copyHint}
            aria-label={`${t(PRICE_LABEL_KEYS[price.key])} ${copyHint}`}
            onClick={() => copyValue(buildListingCopyValue(item, price.key))}
          >
            <span>{t(PRICE_LABEL_KEYS[price.key])}</span>
            <span>{price.text}</span>
          </button>
        ))}
      </div>
    </section>
  )
}

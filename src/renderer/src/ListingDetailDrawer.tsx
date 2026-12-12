import { useCallback, useMemo } from 'react'
import type { ArchivedListing } from './electron-api'
import { DETAIL_KEYS, DETAIL_TEXT_MISSING, isValidDetailValue } from '../../shared/details'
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
  /** The loaded detail belongs to the currently selected catalog. */
  detailReady: boolean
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
  detailReady,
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
  // Never copy placeholder or stale detail values while the real row is missing.
  const copyBlocked = degraded || loading || !detailReady
  const blockedNotice = degraded ? t('listing.detail.unavailable') : t('listing.detail.loading')
  const quantityText = formatListingQuantity(item.quantity)

  const copy = useCallback(async (text: string) => {
    if (copyBlocked) {
      onNotice(blockedNotice, false)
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
  }, [copyBlocked, blockedNotice, onNotice, t])

  /** Clickable rows copy their bare value; an empty cell shows a hint instead. */
  const copyValue = useCallback((value: string | null) => {
    if (copyBlocked) {
      onNotice(blockedNotice, false)
      return
    }
    if (value === null) {
      onNotice(t('listing.detail.empty'), false)
      return
    }
    void copy(value)
  }, [copy, copyBlocked, blockedNotice, onNotice, t])

  const copyHint = t('listing.detail.clickToCopy')
  /** Whitespace-only cells are empty too, so the drawer still shows its dash. */
  const displayValue = (value: string | null): string =>
    isValidDetailValue(value) ? value.trim() : DETAIL_TEXT_MISSING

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
        <button type="button" disabled={copyBlocked} onClick={() => void copy(titleText)}>{t('listing.detail.copyTitle')}</button>
        <button type="button" disabled={copyBlocked} onClick={() => void copy(detailText)}>{t('listing.detail.copyDetail')}</button>
      </div>

      <h4>{t('listing.detail.fields')}</h4>
      <div className="listing-detail-fields">
        <div className="listing-detail-field">
          <span>{t('archive.condition')}</span>
          <span className={isValidDetailValue(item.condition) ? '' : 'missing'}>
            {displayValue(item.condition)}
          </span>
        </div>
        {DETAIL_KEYS.map(key => (
          <div key={key} className="listing-detail-field">
            <span>{t(DETAIL_LABEL_KEYS[key])}</span>
            <span className={isValidDetailValue(item.details[key]) ? '' : 'missing'}>
              {displayValue(item.details[key])}
            </span>
          </div>
        ))}
        <button
          type="button"
          className="listing-detail-field listing-copy-row"
          title={copyHint}
          disabled={copyBlocked}
          aria-label={`${t('archive.stockLocation')} ${copyHint}`}
          onClick={() => copyValue(buildListingCopyValue(item, 'stockLocation'))}
        >
          <span>{t('archive.stockLocation')}</span>
          <span className={isValidDetailValue(item.stockLocation) ? '' : 'missing'}>
            {displayValue(item.stockLocation)}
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
            disabled={copyBlocked}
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

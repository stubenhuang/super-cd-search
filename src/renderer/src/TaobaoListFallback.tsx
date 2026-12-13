import { useCallback } from 'react'
import { useEscapeKey } from './hooks/useEscapeKey'
import { useI18n } from './i18n'
import type { TaobaoFallbackItem } from './platformDetail'
import './TaobaoListFallback.css'

interface TaobaoListFallbackProps {
  catalogNumber: string
  items: readonly TaobaoFallbackItem[]
  onClose: () => void
  onOpenExternal: (url: string) => void
}

/**
 * Only used when the local 拍立淘 browser view is unavailable (cached/archived
 * result, or another catalog owns the shared view). The rows are this card's
 * rawItems, so the products still match the detail table exactly.
 */
export function TaobaoListFallback({ catalogNumber, items, onClose, onOpenExternal }: TaobaoListFallbackProps) {
  const { t } = useI18n()
  const close = useCallback(() => onClose(), [onClose])
  useEscapeKey(true, close)
  return (
    <div className="taobao-fallback-overlay" role="dialog" aria-modal="true" aria-label={t('taobaoList.title')}>
      <div className="taobao-fallback-modal">
        <header className="taobao-fallback-header">
          <div>
            <h2 className="taobao-fallback-title">{t('taobaoList.title')}</h2>
            <p className="taobao-fallback-subtitle">
              <span className="taobao-fallback-catalog">{catalogNumber}</span>
              <span>{t('taobaoList.fallbackHint')}</span>
            </p>
          </div>
          <button type="button" className="taobao-fallback-close" onClick={close}>
            {t('taobaoList.close')}
          </button>
        </header>
        <div className="taobao-fallback-body">
          {items.length === 0 ? (
            <p className="taobao-fallback-empty">{t('taobaoList.unavailable')}</p>
          ) : (
            <ul className="taobao-fallback-rows">
              {items.map((item, index) => (
                <li className="taobao-fallback-row" key={`${item.link ?? item.title}-${index}`}>
                  <span className="taobao-fallback-row-title" title={item.title}>{item.title}</span>
                  <span className="taobao-fallback-row-price">{item.price}</span>
                  {item.link && (
                    <button type="button" className="taobao-fallback-row-link"
                      onClick={() => onOpenExternal(item.link!)}>
                      {t('platformDetail.openLink')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}

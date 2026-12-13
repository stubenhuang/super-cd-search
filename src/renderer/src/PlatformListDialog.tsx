import { useCallback, useEffect } from 'react'
import type { Platform } from '../../shared/types'
import { platformLabel } from '../../shared/platforms'
import { useEscapeKey } from './hooks/useEscapeKey'
import { useCoverImage } from './hooks/useCoverImage'
import { useI18n } from './i18n'
import type { PlatformListItem, PlatformListLink } from './platformDetail'
import './PlatformListDialog.css'

interface PlatformListDialogProps {
  platform: Platform
  catalogNumber: string
  items: readonly PlatformListItem[]
  link: PlatformListLink
  onClose: () => void
  onOpenExternal: (url: string) => void
}

/** A hook-owning cover cell, so hooks are never called in a loop. */
function ListCover({ url }: { url: string | null }) {
  const { t } = useI18n()
  const { containerRef, imageData, error, loaded, onLoad, onError } = useCoverImage(url, { size: 96, lazy: true })
  return (
    <div className="platform-list-cover" ref={containerRef}>
      {url && !error ? (
        <img
          src={imageData || ''}
          className={`platform-list-thumb ${loaded ? 'loaded' : ''}`}
          onLoad={onLoad}
          onError={onError}
          style={{ display: imageData ? 'block' : 'none' }}
          alt=""
        />
      ) : (
        <span className="platform-list-no-image">{t('result.noImage')}</span>
      )}
    </div>
  )
}

/**
 * In-app list page for eBay / 淘宝: the rows are exactly the rawItems that this
 * channel's search returned (no second query, no session token, no login).
 * Each row links to its own product page through the shared external-link guard.
 */
export function PlatformListDialog({ platform, catalogNumber, items, link, onClose, onOpenExternal }: PlatformListDialogProps) {
  const { t } = useI18n()
  const close = useCallback(() => onClose(), [onClose])
  useEscapeKey(true, close)

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previous }
  }, [])

  return (
    <div className="platform-list-overlay" role="dialog" aria-label={t('platformList.title', { platform: platformLabel(platform) })}>
      <div className="platform-list-modal">
        <header className="platform-list-header">
          <div>
            <h2 className="platform-list-title">{t('platformList.title', { platform: platformLabel(platform) })}</h2>
            <p className="platform-list-subtitle">
              <span className="platform-list-catalog">{catalogNumber}</span>
              <span>{t('platformList.count', { count: items.length })}</span>
            </p>
          </div>
          <button type="button" className="platform-list-close" onClick={close}>
            {t('platformList.close')}
          </button>
        </header>
        <div className="platform-list-body">
          {items.length === 0 ? (
            <p className="platform-list-empty">{t('platformList.empty')}</p>
          ) : (
            <ul className="platform-list-rows">
              {items.map((item, index) => (
                <li className="platform-list-row" key={`${item.link ?? item.title}-${index}`}>
                  <ListCover url={item.imageUrl} />
                  <div className="platform-list-info">
                    <span className="platform-list-row-title" title={item.title}>{item.title}</span>
                    <span className="platform-list-row-price">{item.price}</span>
                  </div>
                  {item.link && (
                    <button
                      type="button"
                      className="platform-list-row-link"
                      onClick={() => onOpenExternal(item.link!)}
                    >
                      {t('platformDetail.openLink')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <footer className="platform-list-footer">
          <button type="button" className="platform-list-platform-link" onClick={() => onOpenExternal(link.url)}>
            {t('platformList.openPlatform')}
          </button>
        </footer>
      </div>
    </div>
  )
}

import { useCallback, useEffect, useRef } from 'react'
import { TAOBAO_LIST_CLOSE_CHANNEL, TAOBAO_RISK_CHANNEL, type TaobaoRiskEvent } from '../../shared/taobao-search'
import { useEscapeKey } from './hooks/useEscapeKey'
import { useI18n } from './i18n'
import './TaobaoListDialog.css'

interface TaobaoListDialogProps {
  catalogNumber: string
  onClose: () => void
  onUnavailable: () => void
}

const RISK_PHASES = ['login', 'challenge', 'verifying']

/**
 * The 拍立淘 search runs in a hidden WebContentsView on the local session
 * partition, and that view is left on the result page. This dialog only reports
 * the empty `.taobao-list-view-slot` rect to the main process so the same view
 * becomes visible: no second search, no URL replay, no new browser view.
 */
export function TaobaoListDialog({ catalogNumber, onClose, onUnavailable }: TaobaoListDialogProps) {
  const { t } = useI18n()
  const slotRef = useRef<HTMLDivElement | null>(null)
  const close = useCallback(() => {
    void window.electronAPI.hideTaobaoListPage().catch(() => {})
    onClose()
  }, [onClose])
  const goBack = useCallback(() => {
    void window.electronAPI.backTaobaoListPage(catalogNumber)
      .catch(() => { window.electronAPI.log('warn', 'taobao.list', 'list view back failed') })
  }, [catalogNumber])
  useEscapeKey(true, close)

  useEffect(() => {
    const element = slotRef.current
    if (!element) return
    let alive = true
    let lastRect = ''
    // Once the view is shown, a resize on an item page must not swap this
    // dialog for the cached-rows fallback: `show` refuses when the live URL
    // no longer equals the captured result page.
    let shown = false
    const show = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`
      if (key === lastRect) return
      lastRect = key
      void window.electronAPI.showTaobaoListPage(catalogNumber, {
        x: rect.left, y: rect.top, width: rect.width, height: rect.height
      }).then(ok => {
        if (!alive) return
        if (ok) shown = true
        else if (shown) window.electronAPI.log('debug', 'taobao.list', 'list page recheck unavailable')
        else onUnavailable()
      }).catch(() => {
        if (!alive) return
        if (shown) window.electronAPI.log('warn', 'taobao.list', 'list page recheck failed')
        else onUnavailable()
      })
    }
    show()
    const observer = new ResizeObserver(show)
    observer.observe(element)
    window.addEventListener('resize', show)
    return () => {
      alive = false
      observer.disconnect()
      window.removeEventListener('resize', show)
      void window.electronAPI.hideTaobaoListPage().catch(() => {})
    }
  }, [catalogNumber, onUnavailable])

  // A verification dialog owns the same view; step aside so its QR code is visible.
  useEffect(() => {
    void window.electronAPI.getTaobaoRiskState()
      .then(state => { if (state && RISK_PHASES.includes(state.phase)) close() })
      .catch(() => {})
    const unsubscribe = window.electronAPI.receive(TAOBAO_RISK_CHANNEL, (...args: unknown[]) => {
      const next = args[0]
      if (next && typeof next === 'object' && 'phase' in next &&
          RISK_PHASES.includes((next as TaobaoRiskEvent).phase)) close()
    })
    const unsubscribeJob = window.electronAPI.receive(TAOBAO_LIST_CLOSE_CHANNEL, () => close())
    return () => { unsubscribe(); unsubscribeJob() }
  }, [close])

  return (
    <div className="taobao-list-overlay" role="dialog" aria-modal="true" aria-label={t('taobaoList.title')}>
      <div className="taobao-list-bar">
        <strong className="taobao-list-title">{t('taobaoList.title')}</strong>
        <span className="taobao-list-catalog">{catalogNumber}</span>
        <span className="taobao-list-hint">{t('taobaoList.hint')}</span>
        <button type="button" className="taobao-list-back" title="每次后退一页" onClick={goBack}>
          {t('taobaoList.back')}
        </button>
        <button type="button" className="taobao-list-close" onClick={close}>
          {t('taobaoList.close')}
        </button>
      </div>
      <div className="taobao-list-view-slot" ref={slotRef} />
    </div>
  )
}

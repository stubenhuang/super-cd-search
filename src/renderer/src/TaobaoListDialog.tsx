import { useCallback, useEffect, useRef, useState } from 'react'
import { TAOBAO_LIST_CLOSE_CHANNEL, TAOBAO_RISK_CHANNEL, type TaobaoListBackResult, type TaobaoRiskEvent } from '../../shared/taobao-search'
import { useEscapeKey } from './hooks/useEscapeKey'
import { useI18n, type TranslationKey } from './i18n'
import './TaobaoListDialog.css'

interface TaobaoListDialogProps {
  catalogNumber: string
  onClose: () => void
  onUnavailable: () => void
}

const RISK_PHASES = ['login', 'challenge', 'verifying']
const BACK_HINTS: Record<Exclude<TaobaoListBackResult, 'ok'>, TranslationKey> = {
  busy: 'taobaoList.backBusy',
  invalid: 'taobaoList.backRestart',
  wrongCatalog: 'taobaoList.backWrongCatalog',
  noHistory: 'taobaoList.backNoHistory'
}

/**
 * The 拍立淘 search runs in a hidden WebContentsView on the local session
 * partition, and that view is left on the result page. This dialog only reports
 * the empty `.taobao-list-view-slot` rect to the main process so the same view
 * becomes visible: no second search, no URL replay, no new browser view.
 */
export function TaobaoListDialog({ catalogNumber, onClose, onUnavailable }: TaobaoListDialogProps) {
  const { t } = useI18n()
  const [backHint, setBackHint] = useState<string | null>(null)
  const slotRef = useRef<HTMLDivElement | null>(null)
  const barRef = useRef<HTMLDivElement | null>(null)
  const close = useCallback(() => {
    void window.electronAPI.hideTaobaoListPage().catch(() => {})
    onClose()
  }, [onClose])
  const backPending = useRef(false)
  const goBack = useCallback(() => {
    // The invoke resolves before `did-navigate` lands; dedupe concurrent clicks
    // so a rapid double click cannot start two history steps at once.
    if (backPending.current) return
    const api = window.electronAPI
    // A stale preload (app not restarted) has no bridge method yet.
    if (typeof api.backTaobaoListPage !== 'function') {
      setBackHint(t('taobaoList.backRestart'))
      return
    }
    if (typeof api.log === 'function') api.log('debug', 'taobao.list', 'back button clicked', { catalogNumber })
    backPending.current = true
    void api.backTaobaoListPage(catalogNumber)
      .then(result => {
        // An older main process still resolves the legacy boolean shape.
        const raw: unknown = result
        if (raw === 'ok' || raw === true) { setBackHint(null); return }
        const key = typeof raw === 'string' && Object.hasOwn(BACK_HINTS, raw)
          ? BACK_HINTS[raw as Exclude<TaobaoListBackResult, 'ok'>]
          : raw === false ? 'taobaoList.backNoHistory' : 'taobaoList.backFailed'
        setBackHint(t(key))
        api.log('warn', 'taobao.list', 'list view back refused', { result: String(raw) })
      })
      .catch(() => {
        setBackHint(t('taobaoList.backFailed'))
        api.log('warn', 'taobao.list', 'list view back failed')
      })
      .finally(() => { backPending.current = false })
      .catch(() => {})
  }, [catalogNumber, t])
  useEffect(() => setBackHint(null), [catalogNumber])
  useEscapeKey(true, close)

  useEffect(() => {
    const element = slotRef.current
    if (!element) return
    let alive = true
    let lastRect = ''
    const show = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      // The native view paints above this DOM and takes mouse events over its
      // whole rect. Report the top bar's bottom edge so the main process can
      // keep the view strictly below the 返回列表页 / 关闭 buttons.
      const barBottom = barRef.current?.getBoundingClientRect().bottom ?? rect.top
      const safeTop = Math.max(rect.top, barBottom)
      const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)},${Math.round(safeTop)}`
      if (key === lastRect) return
      lastRect = key
      void window.electronAPI.showTaobaoListPage(catalogNumber, {
        x: rect.left, y: rect.top, width: rect.width, height: rect.height, safeTop
      }).then(ok => { if (alive && !ok) onUnavailable() })
        .catch(() => { if (alive) onUnavailable() })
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

  // Temporary hit-test probe: distinguishes a native-view hit from a DOM-layer
  // hit. Only coordinates, class names and bar membership are logged.
  useEffect(() => {
    const probe = (event: MouseEvent) => {
      const api = window.electronAPI
      if (typeof api.log !== 'function') return
      const hit = document.elementFromPoint(event.clientX, event.clientY)
      api.log('debug', 'taobao.list', 'list overlay mousedown', {
        x: Math.round(event.clientX), y: Math.round(event.clientY),
        target: String((event.target as Element | null)?.className ?? ''),
        hit: String(hit?.className ?? hit?.tagName ?? ''),
        inBar: !!barRef.current?.contains(hit)
      })
    }
    document.addEventListener('mousedown', probe, true)
    return () => document.removeEventListener('mousedown', probe, true)
  }, [])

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
      <div className="taobao-list-bar" ref={barRef}>
        <strong className="taobao-list-title">{t('taobaoList.title')}</strong>
        <span className="taobao-list-catalog">{catalogNumber}</span>
        <span className="taobao-list-hint">{t('taobaoList.hint')}</span>
        {backHint && <span className="taobao-list-back-hint" role="status">{backHint}</span>}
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

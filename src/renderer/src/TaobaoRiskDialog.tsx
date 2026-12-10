import { useEffect, useRef, useState } from 'react'
import { TAOBAO_RISK_CHANNEL, type TaobaoRiskEvent, type TaobaoRiskPhase } from '../../shared/taobao-search'
import { useI18n } from './i18n'
import './TaobaoRiskDialog.css'

const VISIBLE_PHASES: readonly TaobaoRiskPhase[] = ['login', 'challenge', 'verifying']

/**
 * A WebContentsView always paints above the renderer, so the verification page
 * is placed inside the empty `.taobao-risk-view-slot` div: its rect is reported
 * to the main process while the dialog is open, and cleared on every terminal
 * phase. Text/buttons live outside the slot so they stay clickable.
 */
export function TaobaoRiskDialog() {
  const { t } = useI18n()
  const [event, setEvent] = useState<TaobaoRiskEvent>({ phase: 'idle', reason: null, catalogNumber: null })
  const slotRef = useRef<HTMLDivElement | null>(null)
  const visible = VISIBLE_PHASES.includes(event.phase)

  useEffect(() => {
    let alive = true
    void window.electronAPI.getTaobaoRiskState()
      .then(state => { if (alive && state) setEvent(state) })
      .catch(() => {})
    const unsubscribe = window.electronAPI.receive(TAOBAO_RISK_CHANNEL, (...args: unknown[]) => {
      const next = args[0]
      if (next && typeof next === 'object' && 'phase' in next) setEvent(next as TaobaoRiskEvent)
    })
    return () => { alive = false; unsubscribe() }
  }, [])

  useEffect(() => {
    if (!visible) {
      void window.electronAPI.setTaobaoRiskBounds(null).catch(() => {})
      return
    }
    const element = slotRef.current
    if (!element) return
    const send = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      void window.electronAPI.setTaobaoRiskBounds({
        x: rect.left, y: rect.top, width: rect.width, height: rect.height
      }).catch(() => {})
    }
    send()
    const observer = new ResizeObserver(send)
    observer.observe(element)
    window.addEventListener('resize', send)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', send)
      void window.electronAPI.setTaobaoRiskBounds(null).catch(() => {})
    }
  }, [visible])

  if (!visible) return null
  const isLogin = event.phase === 'login' || event.reason === 'login'

  return (
    <div className="taobao-risk-overlay">
      <div className="taobao-risk-modal">
        <div className="taobao-risk-side">
          <h2 className="taobao-risk-title">{t(isLogin ? 'taobaoRisk.title.login' : 'taobaoRisk.title.challenge')}</h2>
          <p className="taobao-risk-desc">{t(isLogin ? 'taobaoRisk.desc.login' : 'taobaoRisk.desc.challenge')}</p>
          {event.phase === 'verifying' && <p className="taobao-risk-hint">{t('taobaoRisk.verifying')}</p>}
          {event.catalogNumber && <p className="taobao-risk-catalog">{event.catalogNumber}</p>}
          <button type="button" className="taobao-risk-cancel" onClick={() => void window.electronAPI.cancelTaobaoRisk('cancel')}>
            {t('taobaoRisk.cancel')}
          </button>
        </div>
        <div className="taobao-risk-view-slot" ref={slotRef} />
      </div>
    </div>
  )
}

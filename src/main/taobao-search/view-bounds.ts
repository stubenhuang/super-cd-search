import { type TaobaoViewBounds } from '../../shared/taobao-search'

/** Gap below the dialog's top bar, absorbing small native-view coordinate offsets. */
const HIT_GAP = 10
/** Never shrink the result page below a usable height to satisfy a stale hint. */
const MIN_HEIGHT = 80

/**
 * A WebContentsView always paints above the renderer DOM and takes mouse
 * events over its whole rect: any overlap with the dialog's top bar makes its
 * 返回列表页 / 关闭 buttons unclickable with the mouse (keyboard focus still
 * works, which hides the fault). When the renderer reports the bar edge
 * (`safeTop`), keep the bottom edge fixed and start the view at least HIT_GAP
 * below that safety line. Other callers (verification dialog) get plain
 * rounding: their buttons are outside the view's slot.
 */
export function clampTaobaoViewBounds(bounds: TaobaoViewBounds): TaobaoViewBounds {
  const x = Math.max(0, Math.round(bounds.x))
  const top = Math.max(0, Math.round(bounds.y))
  const width = Math.max(1, Math.round(bounds.width))
  const height = Math.max(1, Math.round(bounds.height))
  if (typeof bounds.safeTop !== 'number' || !Number.isFinite(bounds.safeTop)) {
    return { x, y: top, width, height }
  }
  const bottom = top + height
  const minTop = top + HIT_GAP
  // A short slot keeps the gap even if the result ends up below MIN_HEIGHT.
  const maxTop = Math.max(minTop, bottom - MIN_HEIGHT)
  const hinted = Math.max(0, Math.round(bounds.safeTop))
  const usable = hinted >= top && hinted <= maxTop - HIT_GAP
  const y = Math.min(maxTop, usable ? Math.max(minTop, hinted + HIT_GAP) : minTop)
  return { x, y, width, height: Math.max(1, bottom - y) }
}

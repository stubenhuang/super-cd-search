/** Explicit row geometry shared by CSS (`--listing-row-step`) and the window. */
export const LISTING_ROW_HEIGHT = 70
export const LISTING_ROW_GAP = 8
export const LISTING_ROW_STEP = LISTING_ROW_HEIGHT + LISTING_ROW_GAP
/** 5 rows ≈ 390px, slightly beyond useCoverImage's 300px rootMargin. */
export const LISTING_OVERSCAN = 5

export interface ListingWindow {
  start: number
  end: number
  padTop: number
  padBottom: number
}

interface WindowInput {
  scrollTop: number
  viewportHeight: number
  total: number
  rowStep?: number
  overscan?: number
}

function finite(value: number | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/** Pure window calculation for the fixed-row-height virtual list. */
export function computeListingWindow(input: WindowInput): ListingWindow {
  const step = Math.max(1, finite(input.rowStep, LISTING_ROW_STEP))
  const overscan = Math.max(0, Math.floor(finite(input.overscan, LISTING_OVERSCAN)))
  const total = Math.max(0, Math.floor(finite(input.total)))
  const scrollTop = finite(input.scrollTop)
  const viewportHeight = finite(input.viewportHeight)
  const start = clamp(Math.floor(scrollTop / step) - overscan, 0, Math.max(0, total - 1))
  const end = clamp(Math.ceil((scrollTop + viewportHeight) / step) + overscan, 0, total)
  return {
    start,
    end: Math.max(start, end),
    padTop: start * step,
    padBottom: Math.max(0, (total - Math.max(start, end)) * step)
  }
}

/** Scroll offset that centres an index; clamped to the reachable range. */
export function indexToScrollTop(
  index: number,
  viewportHeight: number,
  total: number,
  rowStep = LISTING_ROW_STEP
): number {
  const step = Math.max(1, finite(rowStep, LISTING_ROW_STEP))
  const height = finite(viewportHeight)
  const count = Math.max(0, Math.floor(finite(total)))
  const target = clamp(finite(index), 0, Math.max(0, count - 1)) * step
  const desired = target - Math.max(0, (height - step) / 2)
  return clamp(desired, 0, Math.max(0, count * step - height))
}

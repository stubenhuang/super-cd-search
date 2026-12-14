import { describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import {
  disposeTaobaoSession, getTaobaoSession, goBackInHistory, navigateSession, reapplyShownBounds
} from '../src/main/taobao-search/session-view'
import { setMainWindow } from '../src/main/window-ref'
import { TAOBAO_IMAGE_SEARCH_URL, TAOBAO_BACK_ACTION_URL } from '../src/shared/taobao-search'

interface FakeNav {
  canGoBack?: () => boolean
  goBack?: () => void
  canGoToOffset?: (offset: number) => boolean
  goToOffset?: (offset: number) => void
  getActiveIndex?: () => number
  getAllEntries?: () => { url: string }[]
}

/** Structural WebContents stub: only the history APIs and getURL are needed. */
function fakeWc(url: string, modern?: FakeNav, legacy?: FakeNav): WebContents {
  const wc: Record<string, unknown> = { getURL: vi.fn(() => url) }
  if (modern) wc.navigationHistory = modern
  if (legacy) Object.assign(wc, legacy)
  return wc as unknown as WebContents
}

const ITEM_URL = 'https://item.taobao.com/item.htm?id=1'

describe('拍立淘 view one-step back', () => {
  it('uses navigationHistory when an entry is available', () => {
    const canGoBack = vi.fn(() => true)
    const goBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack, goBack }))).toBe(true)
    expect(canGoBack).toHaveBeenCalledTimes(1)
    expect(goBack).toHaveBeenCalledTimes(1)
  })

  /**
   * Electron 41 WebContentsView: a link navigation or a same-document
   * pushState leaves `canGoBack()` false (and `goBack()` a no-op) while the
   * entry exists in `getActiveIndex()` / `canGoToOffset(-1)`. That is exactly
   * the 拍立淘 product-detail step the button must undo.
   */
  const spaDetailNav = (overrides: FakeNav = {}) => {
    // Electron 41 moves the active index synchronously on a history step.
    let index = 2
    return {
      canGoBack: vi.fn(() => false),
      goBack: vi.fn(),
      canGoToOffset: vi.fn(() => true),
      goToOffset: vi.fn(() => { index -= 1 }),
      getActiveIndex: () => index,
      getAllEntries: () => [
        { url: 'https://s.taobao.com/' },
        { url: 'https://s.taobao.com/' },
        { url: SPA_DETAIL_URL }
      ],
      ...overrides
    }
  }
  const SPA_DETAIL_URL = 'https://s.taobao.com/detail?id=1'

  it('steps back through the offset API when canGoBack() hides a link/SPA entry', () => {
    const nav = spaDetailNav()
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, nav))).toBe(true)
    expect(nav.canGoToOffset).toHaveBeenCalledWith(-1)
    expect(nav.goToOffset).toHaveBeenCalledWith(-1)
    expect(nav.goBack).not.toHaveBeenCalled()
    // A cross-document link navigation behaves the same way.
    const linked = spaDetailNav()
    expect(goBackInHistory(fakeWc(ITEM_URL, linked))).toBe(true)
    expect(linked.goToOffset).toHaveBeenCalledWith(-1)
    expect(linked.getActiveIndex()).toBe(1)
  })

  it('keeps the result-page floor on the offset path', () => {
    const nav = spaDetailNav()
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, nav), 2)).toBe(false)
    expect(nav.goToOffset).not.toHaveBeenCalled()
    expect(nav.canGoToOffset).not.toHaveBeenCalled()
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, nav), 1)).toBe(true)
    expect(nav.goToOffset).toHaveBeenCalledWith(-1)
  })

  it('refuses an off-allowlist history target even on the offset path', () => {
    const nav = spaDetailNav({
      getAllEntries: () => [
        { url: 'https://s.taobao.com/' },
        { url: 'https://passport.taobao.com/member/login.jhtml' },
        { url: SPA_DETAIL_URL }
      ]
    })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, nav))).toBe(false)
    expect(nav.goToOffset).not.toHaveBeenCalled()
    expect(nav.goBack).not.toHaveBeenCalled()
  })

  it('falls back to goBack()/legacy when the offset API cannot step back', () => {
    const goToOffset = vi.fn()
    const goBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, spaDetailNav({
      canGoToOffset: () => false, canGoBack: () => true, goBack, goToOffset
    })))).toBe(true)
    expect(goBack).toHaveBeenCalledTimes(1)
    expect(goToOffset).not.toHaveBeenCalled()
    // An older navigationHistory without offset methods still uses goBack().
    const legacyGoBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack: () => true, goBack: legacyGoBack }))).toBe(true)
    expect(legacyGoBack).toHaveBeenCalledTimes(1)
    // Nothing can step back: report a refusal rather than a fake success.
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, spaDetailNav({ canGoToOffset: () => false })))).toBe(false)
    // An incomplete offset API must not hide the legacy methods.
    const completeGoBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, { goToOffset: vi.fn() },
      { canGoBack: () => true, goBack: completeGoBack }))).toBe(true)
    expect(completeGoBack).toHaveBeenCalledTimes(1)
    // A throwing offset probe must not hide a working goBack().
    expect(goBackInHistory(fakeWc(ITEM_URL, spaDetailNav({
      canGoToOffset: () => { throw new Error('view gone') }, canGoBack: () => true, goBack
    })))).toBe(true)
    // Without history metadata the offset path is skipped entirely.
    const noMetadata = spaDetailNav({ getActiveIndex: undefined, getAllEntries: undefined, canGoBack: () => true })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, noMetadata))).toBe(true)
    expect(noMetadata.canGoToOffset).not.toHaveBeenCalled()
    expect(noMetadata.goBack).toHaveBeenCalledTimes(1)
  })

  it('does not step by offset when the target entry cannot be resolved', () => {
    const short = spaDetailNav({ getAllEntries: () => [] })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, short))).toBe(false)
    expect(short.canGoToOffset).not.toHaveBeenCalled()
    expect(short.goToOffset).not.toHaveBeenCalled()
    // A working fallback is still allowed when metadata is unusable.
    const fallback = spaDetailNav({ getAllEntries: () => [], canGoBack: () => true })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, fallback))).toBe(true)
    expect(fallback.canGoToOffset).not.toHaveBeenCalled()
    expect(fallback.goBack).toHaveBeenCalledTimes(1)
  })

  it('refuses when the history index moves while reading the entry snapshot', () => {
    let index = 2
    const nav = spaDetailNav({
      getActiveIndex: () => index,
      getAllEntries: () => {
        index = 3
        return [{ url: 'https://s.taobao.com/' }, { url: SPA_DETAIL_URL }]
      }
    })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, nav))).toBe(false)
    expect(nav.canGoToOffset).not.toHaveBeenCalled()
  })

  it('does not report success when the offset step did not move', () => {
    const noOp = spaDetailNav({ goToOffset: vi.fn() })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, noOp))).toBe(false)
    expect(noOp.goToOffset).toHaveBeenCalledWith(-1)
  })

  it('keeps the navigationHistory receiver and swallows offset API errors', () => {
    // A navigationHistory-shaped object: the native methods must be invoked on
    // the object itself, not copied into a wrapper with a different receiver.
    class NativeNav {
      stepped: number[] = []
      private index = 2
      canGoBack() { this.guard(); return false }
      goBack() { this.guard() }
      canGoToOffset(offset: number) { this.guard(); return offset === -1 }
      goToOffset(offset: number) { this.guard(); this.stepped.push(offset); this.index -= 1 }
      getActiveIndex() { return this.index }
      getAllEntries() {
        return [{ url: 'https://s.taobao.com/' }, { url: 'https://s.taobao.com/' }, { url: SPA_DETAIL_URL }]
      }
      private guard() { if (!(this instanceof NativeNav)) throw new Error('Illegal invocation') }
    }
    const nav = new NativeNav()
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, nav))).toBe(true)
    expect(nav.stepped).toEqual([-1])
    expect(nav.getActiveIndex()).toBe(1)
    const throwing = new NativeNav()
    vi.spyOn(throwing, 'canGoToOffset').mockImplementation(() => { throw new Error('view gone') })
    expect(goBackInHistory(fakeWc(SPA_DETAIL_URL, throwing))).toBe(false)
    expect(throwing.stepped).toEqual([])
  })

  it('does not move when there is no back entry', () => {
    const goBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack: vi.fn(() => false), goBack }))).toBe(false)
    expect(goBack).not.toHaveBeenCalled()
  })

  it('tolerates a navigationHistory without canGoBack (global Electron mock)', () => {
    const goBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, { goBack }))).toBe(false)
    expect(goBack).not.toHaveBeenCalled()
  })

  it('falls back to the legacy WebContents methods', () => {
    const canGoBack = vi.fn(() => true)
    const goBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, undefined, { canGoBack, goBack }))).toBe(true)
    expect(canGoBack).toHaveBeenCalledTimes(1)
    expect(goBack).toHaveBeenCalledTimes(1)
    const legacyGoBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, undefined, { canGoBack: () => false, goBack: legacyGoBack }))).toBe(false)
    expect(goBackInHistory(fakeWc(ITEM_URL, undefined, { canGoBack: () => true }))).toBe(false)
    expect(legacyGoBack).not.toHaveBeenCalled()
    // An incomplete navigationHistory must not hide legacy methods.
    expect(goBackInHistory(fakeWc(ITEM_URL, { goBack: vi.fn() }, { canGoBack, goBack }))).toBe(true)
    expect(goBack).toHaveBeenCalledTimes(2)
  })

  it('allows same-URL SPA steps but refuses an off-allowlist redirect hop', () => {
    const withTarget = (targetUrl: string) => {
      const goBack = vi.fn()
      return {
        goBack,
        wc: fakeWc(ITEM_URL, {
          canGoBack: () => true,
          goBack,
          getActiveIndex: () => 2,
          getAllEntries: () => [
            { url: 'https://s.taobao.com/' },
            { url: targetUrl },
            { url: ITEM_URL }
          ]
        })
      }
    }
    // Same-document SPA detail: the entry URL equals the page URL.
    const spa = fakeWc('https://s.taobao.com/', {
      canGoBack: () => true,
      goBack: vi.fn(),
      getActiveIndex: () => 2,
      getAllEntries: () => [
        { url: 'https://s.taobao.com/' },
        { url: 'https://s.taobao.com/' },
        { url: 'https://s.taobao.com/' }
      ]
    })
    expect(goBackInHistory(spa)).toBe(true)
    const allowed = withTarget('https://s.taobao.com/search?q=cover')
    expect(goBackInHistory(allowed.wc)).toBe(true)
    expect(allowed.goBack).toHaveBeenCalledTimes(1)
    const unsafe = withTarget('https://passport.taobao.com/member/login.jhtml')
    expect(goBackInHistory(unsafe.wc)).toBe(false)
    expect(unsafe.goBack).not.toHaveBeenCalled()
    // No history metadata available: stay with the canGoBack guard alone.
    const metadataFreeGoBack = vi.fn()
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack: () => true, goBack: metadataFreeGoBack }))).toBe(true)
    expect(metadataFreeGoBack).toHaveBeenCalledTimes(1)
  })

  it('only steps back when the live history entry is past the captured result page', () => {
    const atResult = fakeWc(ITEM_URL, {
      canGoBack: () => true, goBack: vi.fn(), getActiveIndex: () => 2,
      getAllEntries: () => [{ url: 'https://s.taobao.com/' }, { url: ITEM_URL }]
    })
    expect(goBackInHistory(atResult, 2)).toBe(false)
    const pastResult = fakeWc(ITEM_URL, {
      canGoBack: () => true, goBack: vi.fn(), getActiveIndex: () => 3,
      getAllEntries: () => [{ url: 'https://s.taobao.com/' }, { url: ITEM_URL }]
    })
    expect(goBackInHistory(pastResult, 2)).toBe(true)
    // Without index metadata the browser-like back still works.
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack: () => true, goBack: vi.fn() }), 2)).toBe(true)
  })

  it('only steps back from a page the view itself is allowed to visit', () => {
    for (const url of [
      ITEM_URL, 'https://s.taobao.com/search?q=cover', 'https://s.taobao.com/#/item/1',
      'https://www.tmall.com/', 'https://login.taobao.com/member/login.jhtml'
    ]) {
      const goBack = vi.fn()
      expect(goBackInHistory(fakeWc(url, { canGoBack: () => true, goBack }))).toBe(true)
      expect(goBack).toHaveBeenCalledTimes(1)
    }
    for (const url of ['', 'about:blank', 'https://example.com/']) {
      const goBack = vi.fn()
      expect(goBackInHistory(fakeWc(url, { canGoBack: () => true, goBack }))).toBe(false)
      expect(goBack).not.toHaveBeenCalled()
    }
  })

  it('swallows history API errors', () => {
    const throwing = () => { throw new Error('view gone') }
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack: throwing, goBack: vi.fn() }))).toBe(false)
    expect(goBackInHistory(fakeWc(ITEM_URL, { canGoBack: () => true, goBack: throwing }))).toBe(false)
    expect(goBackInHistory(fakeWc(ITEM_URL, undefined, { canGoBack: throwing, goBack: vi.fn() }))).toBe(false)
    const destroyed = {
      getURL: throwing,
      navigationHistory: { canGoBack: () => true, goBack: vi.fn() }
    } as unknown as WebContents
    expect(goBackInHistory(destroyed)).toBe(false)
  })
})

describe('拍立淘 view placement after a navigation', () => {
  it('re-places the view below the top bar while the list dialog owns it', () => {
    const setBounds = vi.fn()
    const view = { setBounds }
    reapplyShownBounds({ view, shownBounds: { x: 20, y: 20, width: 1160, height: 760, safeTop: 60 } } as never)
    expect(setBounds).toHaveBeenCalledWith({ x: 20, y: 70, width: 1160, height: 710 })
    // Idempotent: a later navigation repeats the same clamped rect.
    reapplyShownBounds({ view, shownBounds: { x: 20, y: 20, width: 1160, height: 760, safeTop: 60 } } as never)
    expect(setBounds).toHaveBeenCalledTimes(2)
  })

  it('does not move a hidden view or one owned by the verification dialog', () => {
    const setBounds = vi.fn()
    reapplyShownBounds({ view: { setBounds }, shownBounds: null } as never)
    expect(setBounds).not.toHaveBeenCalled()
  })

  it('swallows a destroyed view during a late navigation event', () => {
    expect(() => reapplyShownBounds({
      view: { setBounds: () => { throw new Error('Object has been destroyed') } },
      shownBounds: { x: 20, y: 60, width: 1000, height: 600 }
    } as never)).not.toThrow()
  })

  it('reapplies bounds from did-navigate and main-frame did-navigate-in-page', async () => {
    disposeTaobaoSession()
    const addChildView = vi.fn()
    setMainWindow({
      isDestroyed: vi.fn(() => false),
      contentView: { addChildView, removeChildView: vi.fn() }
    } as never)
    try {
      const session = getTaobaoSession()
      const view = addChildView.mock.calls[0][0]
      view.webContents.getURL.mockReturnValue(ITEM_URL)
      let activeIndex = 3
      const goToOffset = vi.fn(() => { activeIndex -= 1 })
      view.webContents.navigationHistory = {
        canGoBack: () => false,
        goBack: vi.fn(),
        canGoToOffset: () => true,
        goToOffset,
        getActiveIndex: () => activeIndex,
        getAllEntries: () => [
          { url: 'https://s.taobao.com/search?q=cover' },
          { url: 'https://s.taobao.com/search?q=cover' },
          { url: 'https://s.taobao.com/search?q=cover' },
          { url: ITEM_URL }
        ]
      }
      view.webContents.debugger.isAttached.mockReturnValue(true)
      const handlers = new Map<string, (...args: unknown[]) => void>()
      for (const [event, fn] of view.webContents.on.mock.calls) handlers.set(event, fn)
      for (const event of ['did-navigate', 'did-navigate-in-page', 'did-finish-load']) {
        expect(view.webContents.on.mock.calls.filter(([name]) => name === event)).toHaveLength(1)
      }
      const clamped = { x: 20, y: 70, width: 1160, height: 710 }
      session.setVisibleRect({ x: 20, y: 20, width: 1160, height: 760, safeTop: 60 })
      expect(view.setBounds).toHaveBeenLastCalledWith(clamped)
      view.setBounds.mockClear()
      handlers.get('did-navigate')?.({}, 'https://item.taobao.com/item.htm?id=1')
      expect(view.setBounds).toHaveBeenCalledWith(clamped)
      view.setBounds.mockClear()
      handlers.get('did-navigate-in-page')?.({}, 'https://s.taobao.com/', true)
      expect(view.setBounds).toHaveBeenCalledWith(clamped)
      view.setBounds.mockClear()
      handlers.get('did-navigate-in-page')?.({}, 'https://s.taobao.com/', false)
      expect(view.setBounds).not.toHaveBeenCalled()
      handlers.get('did-finish-load')?.({})
      expect(view.setBounds).toHaveBeenCalledWith(clamped)
      // The in-page back button's window.open is denied without navigating.
      const openHandler = view.webContents.setWindowOpenHandler.mock.calls[0][0]
      view.webContents.loadURL.mockClear()
      expect(openHandler({ url: TAOBAO_BACK_ACTION_URL })).toEqual({ action: 'deny' })
      expect(view.webContents.loadURL).not.toHaveBeenCalled()
      await new Promise(resolve => setImmediate(resolve))
      expect(goToOffset).toHaveBeenCalledWith(-1)
      expect(activeIndex).toBe(2)
    } finally {
      disposeTaobaoSession()
      setMainWindow(null)
    }
  })
})

describe('拍立淘 view ownership on a new job', () => {
  const fakeSession = (shownBounds: { x: number; y: number; width: number; height: number } | null) => {
    let finish: (() => void) | null = null
    const setBounds = vi.fn()
    const wc = {
      getURL: vi.fn(() => ITEM_URL),
      loadURL: vi.fn(async () => { finish?.() }),
      on: vi.fn((event: string, fn: () => void) => { if (event === 'did-finish-load') finish = fn }),
      removeListener: vi.fn()
    }
    const state = {
      view: { setBounds },
      wc,
      capture: { invalidate: vi.fn() },
      resultPageUrl: ITEM_URL,
      resultPageCatalog: 'SICP-6480',
      resultPageIndex: 3,
      shownBounds,
      armedCatalog: 'SICP-6480',
      armed: true
    }
    return { state, setBounds }
  }

  it('drops list-view ownership and hides the view when a new image search starts', async () => {
    const { state, setBounds } = fakeSession({ x: 10, y: 20, width: 800, height: 600 })
    await navigateSession(state as never, TAOBAO_IMAGE_SEARCH_URL)
    expect(state.shownBounds).toBeNull()
    expect(state.resultPageUrl).toBeNull()
    expect(state.resultPageCatalog).toBeNull()
    expect(state.resultPageIndex).toBeNull()
    expect(setBounds).toHaveBeenCalledWith({ x: -2400, y: -2400, width: 800, height: 600 })
  })

  it('does not move the view when a verification dialog owned it', async () => {
    const { state, setBounds } = fakeSession(null)
    await navigateSession(state as never, TAOBAO_IMAGE_SEARCH_URL)
    expect(state.shownBounds).toBeNull()
    expect(setBounds).not.toHaveBeenCalled()
  })
})

import { describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { goBackInHistory, navigateSession } from '../src/main/taobao-search/session-view'
import { TAOBAO_IMAGE_SEARCH_URL } from '../src/shared/taobao-search'

interface FakeNav {
  canGoBack?: () => boolean
  goBack?: () => void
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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcMain } from 'electron'
import {
  TAOBAO_IMAGE_SEARCH_URL,
  isTaobaoResultPageUrl,
  isTaobaoSessionUrl,
  isTaobaoListViewUrl,
  isUsableTaobaoBounds
} from '../src/shared/taobao-search'
import { clampTaobaoViewBounds } from '../src/main/taobao-search/view-bounds'
import { ebaySearchUrl } from '../src/shared/search-page-urls'
import { registerTaobaoSearchIpc } from '../src/main/ipc/taobao-search'
import { registeredHandler } from './helpers/ipc'

const RESULT_URL = 'https://s.taobao.com/search?imgfile=abc&tfsid=xyz&x5secdata=deadbeef'

const { mockGetUrl, mockGetResultPageUrl, mockGetResultPageCatalog, mockSetVisibleRect, mockHideView, mockGoBack, mockIsListViewShown, mockIsViewUrlAllowed, mockQueueState, mockLoginClearing, mockRiskState } = vi.hoisted(() => ({
  mockGetUrl: vi.fn(() => ''),
  mockGetResultPageUrl: vi.fn(() => null as string | null),
  mockGetResultPageCatalog: vi.fn(() => null as string | null),
  mockHideView: vi.fn(),
  mockSetVisibleRect: vi.fn(),
  mockGoBack: vi.fn(() => true),
  mockIsListViewShown: vi.fn(() => false),
  mockIsViewUrlAllowed: vi.fn(() => true),
  mockQueueState: vi.fn(() => ({ pending: 0, active: false, paused: false, phaseOne: 0 })),
  mockLoginClearing: vi.fn(() => false),
  mockRiskState: vi.fn(() => ({ phase: 'idle', reason: null, catalogNumber: null }))
}))

vi.mock('../src/main/taobao-search/session-view', () => ({
  getTaobaoSession: () => ({
    getUrl: mockGetUrl,
    getResultPageUrl: mockGetResultPageUrl,
    getResultPageCatalog: mockGetResultPageCatalog,
    setVisibleRect: mockSetVisibleRect,
    isListViewShown: mockIsListViewShown,
    isViewUrlAllowed: mockIsViewUrlAllowed,
    goBack: mockGoBack
  }),
  hideTaobaoSessionView: mockHideView,
  disposeTaobaoSession: vi.fn()
}))
vi.mock('../src/main/taobao-search/queue', () => ({
  taobaoQueueState: mockQueueState,
  isTaobaoLoginClearing: mockLoginClearing
}))
vi.mock('../src/main/taobao-search/risk', () => ({
  cancelTaobaoRisk: vi.fn(() => true),
  getTaobaoRiskState: mockRiskState,
  setTaobaoRiskBounds: vi.fn(() => true)
}))

describe('拍立淘 result page URL', () => {
  it('accepts result pages with their full session-bearing query', () => {
    expect(isTaobaoResultPageUrl(RESULT_URL)).toBe(true)
    expect(isTaobaoResultPageUrl('https://s.taobao.com/imgsearch?imgfile=abc')).toBe(true)
  })

  it('rejects the image-search entry, login hops, item pages and unsafe URLs', () => {
    for (const value of [
      TAOBAO_IMAGE_SEARCH_URL, null, undefined, 42, '', 'javascript:alert(1)',
      'http://s.taobao.com/search?q=cover', 'https://s.taobao.com:8080/search?q=cover',
      'https://user:pass@s.taobao.com/search?q=cover', 'https://s.taobao.com.evil.example/search',
      'https://login.taobao.com/member/login.jhtml', 'https://item.taobao.com/item.htm?id=1',
      'https://s.taobao.com/api/search', 'https://s.taobao.com/#/search?q=cover'
    ]) expect(isTaobaoResultPageUrl(value)).toBe(false)
  })

  it('allows only a result page or the SPA entry page in the list view', () => {
    expect(isTaobaoListViewUrl(TAOBAO_IMAGE_SEARCH_URL)).toBe(true)
    expect(isTaobaoListViewUrl(RESULT_URL)).toBe(true)
    for (const value of [
      'https://item.taobao.com/item.htm?id=1', 'https://login.taobao.com/member/login.jhtml',
      'https://s.taobao.com/security/x', 'https://www.taobao.com/', 'https://example.com/search',
      'https://passport.login.taobao.com/search?q=x', 'https://login.m.taobao.com/search',
      'https://s.taobao.com/#/search', null, 42
    ]) expect(isTaobaoListViewUrl(value)).toBe(false)
  })

  it('accepts the image-search entry page as a session page (SPA results)', () => {
    expect(isTaobaoSessionUrl(TAOBAO_IMAGE_SEARCH_URL)).toBe(true)
    expect(isTaobaoSessionUrl(RESULT_URL)).toBe(true)
    expect(isTaobaoSessionUrl('https://login.taobao.com/member/login.jhtml')).toBe(true)
    for (const value of [null, 42, '', 'javascript:alert(1)', 'http://s.taobao.com/',
      'https://s.taobao.com:8080/', 'https://user:pass@s.taobao.com/',
      'https://s.taobao.com/#/search', 'https://s.taobao.com.evil.example/']) {
      expect(isTaobaoSessionUrl(value)).toBe(false)
    }
  })
})

describe('eBay list page URL', () => {
  it('uses the standard search-entry parameters', () => {
    expect(ebaySearchUrl('SICP-6480')).toBe(
      'https://www.ebay.com/sch/i.html?_nkw=SICP-6480&_sacat=0&_from=R40&_trksid=m570.l1313')
  })
})

describe('拍立淘 native view placement', () => {
  it('keeps the native view below the dialog top bar', () => {
    const slot = { x: 20, y: 70.5, width: 1160, height: 709.5, safeTop: 60 }
    expect(clampTaobaoViewBounds(slot)).toEqual({ x: 20, y: 81, width: 1160, height: 700 })
    // A stale/offset report that starts inside the bar is pushed below it,
    // with the bottom edge unchanged so the slot is still filled.
    expect(clampTaobaoViewBounds({ x: 20, y: 10, width: 1160, height: 770, safeTop: 60 }))
      .toEqual({ x: 20, y: 70, width: 1160, height: 710 })
    expect(clampTaobaoViewBounds({ ...slot, safeTop: 200 }))
      .toEqual({ x: 20, y: 210, width: 1160, height: 571 })
    // Callers without a safety line (verification dialog) keep plain rounding.
    expect(clampTaobaoViewBounds({ x: 20, y: 70.5, width: 1160, height: 709.5 }))
      .toEqual({ x: 20, y: 71, width: 1160, height: 710 })
    expect(clampTaobaoViewBounds({ x: 320, y: 52, width: 640, height: 496 }))
      .toEqual({ x: 320, y: 52, width: 640, height: 496 })
    // A short slot keeps the gap even if the resulting height is below MIN_HEIGHT.
    expect(clampTaobaoViewBounds({ x: 20, y: 70, width: 1160, height: 60, safeTop: 70 }))
      .toEqual({ x: 20, y: 80, width: 1160, height: 50 })
  })

  it('never leaves the slot for an out-of-range safety hint', () => {
    const slot = { x: 20, y: 70, width: 1160, height: 710, safeTop: 10000 }
    // Clamp into the slot: a bad hint must not shrink the view to a 1px sliver.
    expect(clampTaobaoViewBounds(slot)).toEqual({ x: 20, y: 80, width: 1160, height: 700 })
    for (const safeTop of [NaN, Infinity, -100, 10000]) {
      const clamped = clampTaobaoViewBounds({ x: -5, y: -5, width: 0, height: 0, safeTop })
      expect(clamped.width).toBeGreaterThan(0)
      expect(clamped.height).toBeGreaterThan(0)
      expect(clamped.x).toBeGreaterThanOrEqual(0)
      expect(clamped.y).toBeGreaterThanOrEqual(0)
    }
    expect(isUsableTaobaoBounds({ x: 1, y: 2, width: 3, height: 4, safeTop: 0 })).toBe(true)
    for (const safeTop of ['120', {}, null, NaN]) {
      expect(isUsableTaobaoBounds({ x: 1, y: 2, width: 3, height: 4, safeTop })).toBe(false)
    }
  })
})

describe('taobao:list IPC handlers', () => {
  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = registeredHandler(ipcMain, channel)
    if (!handler) throw new Error(`missing handler ${channel}`)
    return handler({}, ...args)
  }
  const bounds = { x: 10, y: 20, width: 800, height: 600 }

  beforeEach(() => {
    vi.clearAllMocks()
    // The SPA renders results in place on the image-search entry page.
    mockGetUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    mockGetResultPageUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    mockGetResultPageCatalog.mockReturnValue('SICP-6480')
    mockGoBack.mockReturnValue(true)
    mockIsListViewShown.mockReturnValue(false)
    mockIsViewUrlAllowed.mockReturnValue(true)
    mockQueueState.mockReturnValue({ pending: 0, active: false, paused: false, phaseOne: 0 })
    mockLoginClearing.mockReturnValue(false)
    mockRiskState.mockReturnValue({ phase: 'idle', reason: null, catalogNumber: null })
    registerTaobaoSearchIpc()
  })

  it('shows the local 拍立淘 view after an SPA result was captured', () => {
    expect(typeof registeredHandler(ipcMain, 'taobao:list:show')).toBe('function')
    expect(typeof registeredHandler(ipcMain, 'taobao:list:hide')).toBe('function')
    expect(typeof registeredHandler(ipcMain, 'taobao:list:back')).toBe('function')
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(true)
    expect(mockSetVisibleRect).toHaveBeenCalledWith(bounds)
    expect(invoke('taobao:list:hide')).toBe(true)
    // A navigated result page works the same way.
    mockGetUrl.mockReturnValue(RESULT_URL)
    mockGetResultPageUrl.mockReturnValue(RESULT_URL)
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(true)
  })

  it('refuses while the login state is being cleared', () => {
    mockLoginClearing.mockReturnValue(true)
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    expect(invoke('taobao:list:back', 'SICP-6480')).toBe('busy')
    expect(mockSetVisibleRect).not.toHaveBeenCalled()
    expect(mockGoBack).not.toHaveBeenCalled()
  })

  it('refuses when no result page was captured, on a login hop or with invalid bounds', () => {
    mockGetResultPageUrl.mockReturnValue(null)
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    mockGetResultPageUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    mockGetResultPageCatalog.mockReturnValue('SICP-6480')
    // A captured URL that no longer matches the live page must be refused.
    mockGetUrl.mockReturnValue(RESULT_URL)
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    mockGetUrl.mockReturnValue('https://login.taobao.com/member/login.jhtml')
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    mockGetUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    // A captured URL that no longer matches the live page must be refused.
    mockGetUrl.mockReturnValue(RESULT_URL)
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    mockGetUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    expect(invoke('taobao:list:show', 'SICP-6480', null)).toBe(false)
    expect(invoke('taobao:list:show', 'SICP-6480', { x: 1, y: 2, width: 0, height: 10 })).toBe(false)
    mockGetUrl.mockReturnValue('https://item.taobao.com/item.htm?id=1')
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    expect(mockSetVisibleRect).not.toHaveBeenCalled()
  })

  it('binds the shared view to the catalog whose result page it shows', () => {
    mockGetResultPageCatalog.mockReturnValue('OTHER-CATALOG')
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    expect(invoke('taobao:list:show', '', bounds)).toBe(false)
    expect(invoke('taobao:list:show', 'x'.repeat(201), bounds)).toBe(false)
    expect(mockSetVisibleRect).not.toHaveBeenCalled()
  })

  it('does not block on text-source phase one, but blocks on jobs and risk phases', () => {
    mockQueueState.mockReturnValue({ pending: 0, active: false, paused: false, phaseOne: 3 })
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(true)
    expect(invoke('taobao:list:hide')).toBe(true)
    mockQueueState.mockReturnValue({ pending: 1, active: false, paused: false, phaseOne: 0 })
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
    mockQueueState.mockReturnValue({ pending: 0, active: false, paused: false, phaseOne: 0 })
    mockRiskState.mockReturnValue({ phase: 'login', reason: 'login', catalogNumber: null })
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(false)
  })

  it('keeps the visible view aligned with its slot on a resize over an item page', () => {
    expect(invoke('taobao:list:show', 'SICP-6480', bounds)).toBe(true)
    mockIsListViewShown.mockReturnValue(true)
    mockGetUrl.mockReturnValue('https://item.taobao.com/item.htm?id=1')
    const resized = { x: 5, y: 5, width: 1200, height: 900 }
    expect(invoke('taobao:list:show', 'SICP-6480', resized)).toBe(true)
    expect(mockSetVisibleRect).toHaveBeenLastCalledWith(resized)
    expect(invoke('taobao:list:show', 'OTHER-CATALOG', resized)).toBe(false)
    mockIsViewUrlAllowed.mockReturnValue(false)
    expect(invoke('taobao:list:show', 'SICP-6480', resized)).toBe(false)
    mockIsViewUrlAllowed.mockReturnValue(true)
    mockGetResultPageUrl.mockReturnValue('https://item.taobao.com/item.htm?id=1')
    expect(invoke('taobao:list:show', 'SICP-6480', resized)).toBe(false)
    expect(invoke('taobao:list:hide')).toBe(true)
  })

  it('does not hide the view while the verification dialog owns it', () => {
    mockRiskState.mockReturnValue({ phase: 'challenge', reason: 'slider', catalogNumber: null })
    expect(invoke('taobao:list:hide')).toBe(true)
    expect(mockHideView).not.toHaveBeenCalled()
    mockRiskState.mockReturnValue({ phase: 'idle', reason: null, catalogNumber: null })
    expect(invoke('taobao:list:hide')).toBe(true)
    expect(mockHideView).toHaveBeenCalledTimes(1)
  })
})

describe('taobao:list:back IPC handler', () => {
  const invoke = (...args: unknown[]) => {
    const handler = registeredHandler(ipcMain, 'taobao:list:back')
    if (!handler) throw new Error('missing handler taobao:list:back')
    return handler({}, ...args)
  }
  const ITEM_URL = 'https://item.taobao.com/item.htm?id=1'

  beforeEach(() => {
    vi.clearAllMocks()
    // An item page replaced the SPA result page in the shared view.
    mockGetUrl.mockReturnValue(ITEM_URL)
    mockGetResultPageUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    mockGetResultPageCatalog.mockReturnValue('SICP-6480')
    mockIsListViewShown.mockReturnValue(true)
    mockGoBack.mockReturnValue(true)
    mockIsViewUrlAllowed.mockReturnValue(true)
    mockQueueState.mockReturnValue({ pending: 0, active: false, paused: false, phaseOne: 0 })
    mockLoginClearing.mockReturnValue(false)
    mockRiskState.mockReturnValue({ phase: 'idle', reason: null, catalogNumber: null })
    registerTaobaoSearchIpc()
  })

  it('steps back exactly one entry without touching bounds or replaying a URL', () => {
    expect(invoke('SICP-6480')).toBe('ok')
    expect(invoke('SICP-6480')).toBe('ok')
    expect(mockGoBack).toHaveBeenCalledTimes(2)
    expect(mockGoBack).toHaveBeenCalledWith()
    expect(mockSetVisibleRect).not.toHaveBeenCalled()
    expect(mockHideView).not.toHaveBeenCalled()
  })

  it('does not block an in-place SPA detail whose URL never changed', () => {
    mockGetUrl.mockReturnValue(TAOBAO_IMAGE_SEARCH_URL)
    mockIsListViewShown.mockReturnValue(false)
    mockGetResultPageUrl.mockReturnValue(null)
    expect(invoke('SICP-6480')).toBe('ok')
    expect(mockGoBack).toHaveBeenCalledTimes(1)
  })

  it('reports stale or invalid catalog payloads', () => {
    expect(invoke()).toBe('invalid')
    expect(invoke(42)).toBe('invalid')
    expect(invoke('x'.repeat(201))).toBe('invalid')
    expect(invoke('OTHER-CATALOG')).toBe('wrongCatalog')
    expect(mockGoBack).not.toHaveBeenCalled()
    expect(invoke('SICP-6480')).toBe('ok')
  })

  it('reports busy jobs and verification phases', () => {
    for (const queue of [
      { pending: 0, active: true, paused: false, phaseOne: 0 },
      { pending: 1, active: false, paused: false, phaseOne: 0 },
      { pending: 0, active: false, paused: true, phaseOne: 0 }
    ]) {
      mockQueueState.mockReturnValue(queue)
      expect(invoke('SICP-6480')).toBe('busy')
    }
    mockQueueState.mockReturnValue({ pending: 0, active: false, paused: false, phaseOne: 0 })
    for (const phase of ['login', 'challenge', 'verifying']) {
      mockRiskState.mockReturnValue({ phase, reason: 'login', catalogNumber: null })
      expect(invoke('SICP-6480')).toBe('busy')
    }
    expect(mockGoBack).not.toHaveBeenCalled()
    // Text-source phase one does not own the 拍立淘 view.
    mockRiskState.mockReturnValue({ phase: 'idle', reason: null, catalogNumber: null })
    mockQueueState.mockReturnValue({ pending: 0, active: false, paused: false, phaseOne: 3 })
    expect(invoke('SICP-6480')).toBe('ok')
  })

  it('reports a missing history entry', () => {
    mockGoBack.mockReturnValue(false)
    expect(invoke('SICP-6480')).toBe('noHistory')
    expect(mockGoBack).toHaveBeenCalledTimes(1)
  })
})

import { describe, it, expect, vi, afterEach } from 'vitest'
import { JSDOM } from 'jsdom'
import { MOBILE_APP_JS } from '../src/main/lan/mobile'

/**
 * The phone page is one big inline script (`MOBILE_APP_JS`), so TypeScript and
 * the renderer's `verify:ui` screenshots never execute it: an undefined
 * identifier in there is a silent runtime crash (the IIFE aborts and every
 * listener registered afterwards simply never exists). Running the real body
 * in a jsdom window is the only cheap way to keep that class of bug out.
 */

const ELEMENT_IDS = [
  'toast',
  'scan-btn',
  'file-input',
  'status',
  'search-input',
  'search-run',
  'search-status',
  'search-progress',
  'search-progress-fill',
  'search-progress-summary',
  'search-catalogs'
]

function createFakeElement(id: string) {
  return {
    id,
    innerHTML: '',
    textContent: '',
    hidden: false,
    disabled: false,
    className: '',
    value: '',
    files: null,
    style: {} as Record<string, string>,
    onclick: null,
    classList: {
      add: vi.fn(),
      remove: vi.fn(),
      toggle: vi.fn(),
      contains: vi.fn(() => false)
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setAttribute: vi.fn(),
    getAttribute: vi.fn(() => null),
    appendChild: vi.fn(),
    removeChild: vi.fn(),
    querySelector: vi.fn(() => null),
    querySelectorAll: vi.fn(() => []),
    focus: vi.fn(),
    click: vi.fn()
  }
}

const contexts: Array<ReturnType<typeof runMobileAppJs>> = []

afterEach(() => {
  for (const context of contexts.splice(0)) {
    context.intervals.forEach(handle => clearInterval(handle))
    context.timers.forEach(handle => clearTimeout(handle))
  }
})

function runMobileAppJs(state: Record<string, unknown> = { busy: false, phase: 'idle', catalogs: [] }) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.test/' })
  const elements = new Map<string, ReturnType<typeof createFakeElement>>()

  for (const id of ELEMENT_IDS) {
    elements.set(id, createFakeElement(id))
  }

  const documentStub = {
    getElementById: vi.fn((id: string) => elements.get(id) ?? null),
    addEventListener: vi.fn(),
    querySelector: vi.fn(() => null),
    querySelectorAll: vi.fn(() => []),
    createElement: vi.fn(() => createFakeElement('created')),
    body: createFakeElement('body'),
    documentElement: createFakeElement('html'),
    activeElement: null as unknown,
    hidden: false,
    execCommand: vi.fn(() => true)
  }

  const fetchStub = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ status: 'ok', state })
  }))

  const run = new Function(
    'window',
    'document',
    'fetch',
    'navigator',
    'setInterval',
    'clearInterval',
    'setTimeout',
    'clearTimeout',
    'ZXingWasmReader',
    `"use strict";\n${MOBILE_APP_JS}`
  )

  const intervals: ReturnType<typeof setInterval>[] = []
  const timers: ReturnType<typeof setTimeout>[] = []
  const windowStub = {
    location: { href: 'https://example.test/' },
    isSecureContext: true
  }

  // The script body is wrapped in its own IIFE, so calling it as a function
  // body runs it exactly once, like the browser does with a <script> tag.
  run(
    windowStub,
    documentStub,
    fetchStub,
    { clipboard: { writeText: async () => undefined } },
    (fn: () => void, ms: number) => {
      const handle = setInterval(fn, ms)
      intervals.push(handle)
      return handle
    },
    (handle: ReturnType<typeof setInterval>) => clearInterval(handle),
    (fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms)
      timers.push(handle)
      return handle
    },
    (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    { decodeBarcodeFile: async () => '4943674029365' }
  )

  const context = { documentStub, elements, fetchStub, intervals, timers }
  contexts.push(context)
  return context
}

/** The state poller renders through promise chains; let them settle. */
async function flushRendering(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('MOBILE_APP_JS', () => {
  it('runs to completion and registers the barcode scan listeners', () => {
    let context: ReturnType<typeof runMobileAppJs>
    // An undefined identifier anywhere in the IIFE aborts the whole script,
    // which used to leave the scan button and file input dead.
    expect(() => { context = runMobileAppJs() }).not.toThrow()

    expect(context!.elements.get('scan-btn')!.addEventListener).toHaveBeenCalledWith('click', expect.any(Function))
    expect(context!.elements.get('file-input')!.addEventListener).toHaveBeenCalledWith('change', expect.any(Function))
    expect(context!.elements.get('search-run')!.addEventListener).toHaveBeenCalledWith('click', expect.any(Function))
    expect(context!.elements.get('search-input')!.addEventListener).toHaveBeenCalled()
    // The smart-generation flow dialog and its action channel are gone.
    expect(context!.documentStub.getElementById).not.toHaveBeenCalledWith('flow-dialog')
    expect(context!.documentStub.getElementById).not.toHaveBeenCalledWith('flow-dialog-actions')
    expect(context!.documentStub.addEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(MOBILE_APP_JS).not.toContain('flow-dialog')
    expect(MOBILE_APP_JS).not.toContain('/api/search/flow/')
  })

  it('starts the desktop-state poller and polls immediately once', () => {
    const context = runMobileAppJs()
    expect(context.intervals).toHaveLength(1)
    expect(context.fetchStub).toHaveBeenCalledTimes(1)
    expect(context.fetchStub.mock.calls[0]?.[0]).toBe('/api/search/state')
  })

  it('keeps polling while the page is visible and stops while it is hidden', () => {
    const context = runMobileAppJs()
    const poll = context.intervals[0] as unknown as { _onTimeout?: () => void }
    const tick = poll._onTimeout!
    context.fetchStub.mockClear()

    tick()
    expect(context.fetchStub).toHaveBeenCalledTimes(1)

    // Hidden page: the poller must be a no-op, exactly like the browser.
    context.documentStub.hidden = true
    tick()
    expect(context.fetchStub).toHaveBeenCalledTimes(1)
  })

  it('polls state again when the page becomes visible', () => {
    const context = runMobileAppJs()
    context.fetchStub.mockClear()

    const onVisibilityChange = context.documentStub.addEventListener.mock.calls
      .find(call => call[0] === 'visibilitychange')?.[1] as (() => void) | undefined
    expect(onVisibilityChange).toEqual(expect.any(Function))
    onVisibilityChange!()
    expect(context.fetchStub).toHaveBeenCalledTimes(1)
    expect(context.fetchStub.mock.calls[0]?.[0]).toBe('/api/search/state')

    context.documentStub.hidden = true
    onVisibilityChange!()
    expect(context.fetchStub).toHaveBeenCalledTimes(1)
  })

  it('renders the searching phase with smartSearch chips and no dialog', async () => {
    const context = runMobileAppJs({
      phase: 'searching',
      busy: true,
      input: 'TOCP-1',
      catalogs: ['TOCP-1'],
      platforms: ['smartSearch', 'discogs'],
      total: 2,
      completed: 1,
      percent: 50,
      progress: [{
        catalogNumber: 'TOCP-1',
        platforms: [{ platform: 'smartSearch', status: 'complete' }]
      }],
      error: null
    })
    await flushRendering()

    const { elements } = context
    expect(elements.get('search-input')!.disabled).toBe(true)
    expect(elements.get('search-run')!.disabled).toBe(true)
    expect(elements.get('search-input')!.value).toBe('TOCP-1')
    expect(elements.get('search-progress')!.hidden).toBe(false)
    expect(elements.get('search-progress-fill')!.style.width).toBe('50%')
    expect(elements.get('search-progress-summary')!.textContent).toBe('已完成 1 / 2（50%）')
    expect(elements.get('search-catalogs')!.innerHTML).toContain('TOCP-1')
    expect(elements.get('search-catalogs')!.innerHTML).toContain('智能搜索')
    expect(elements.get('search-catalogs')!.innerHTML).toContain('search-chip complete')
    expect(elements.get('search-catalogs')!.innerHTML).toContain('Discogs')
    expect(elements.get('search-catalogs')!.innerHTML).toContain('search-chip pending')
    expect(elements.get('search-status')!.hidden).toBe(true)
    // No dialog lookups and no flow API calls while rendering a phase.
    expect(context.documentStub.getElementById).not.toHaveBeenCalledWith('flow-dialog')
    expect(context.fetchStub.mock.calls.every(call => call[0] === '/api/search/state')).toBe(true)
  })

  it('shows the done phase inline without any flow action', async () => {
    const context = runMobileAppJs({
      phase: 'done',
      busy: false,
      input: 'VICP-2',
      catalogs: [],
      platforms: [],
      total: 0,
      completed: 0,
      percent: 0,
      progress: [],
      error: null
    })
    await flushRendering()

    const { elements } = context
    expect(elements.get('search-status')!.hidden).toBe(false)
    expect(elements.get('search-status')!.className).toBe('status success')
    expect(elements.get('search-status')!.innerHTML).toContain('搜索完成')
    expect(elements.get('search-progress')!.hidden).toBe(true)
    expect(elements.get('search-input')!.disabled).toBe(false)
    expect(elements.get('search-run')!.disabled).toBe(false)
    expect(elements.get('search-input')!.value).toBe('VICP-2')
    expect(context.fetchStub.mock.calls.every(call => call[0] === '/api/search/state')).toBe(true)
  })
})

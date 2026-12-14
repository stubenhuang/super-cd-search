import { describe, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { TAOBAO_BACK_ACTION_URL } from '../src/shared/taobao-search'

const { mockCdp, mockAttached } = vi.hoisted(() => ({
  mockCdp: vi.fn(async () => ({ result: { value: { ok: true } } })),
  mockAttached: vi.fn(() => true)
}))
vi.mock('../src/main/taobao-search/cdp', () => ({
  cdp: mockCdp,
  ensureAttached: mockAttached,
  debuggerOf: vi.fn()
}))
import {
  injectListBackButton, isBackActionPath, isBackActionUrl, removeListBackButton
} from '../src/main/taobao-search/list-back-button'

const dbg = { isAttached: () => true } as never

function expressionOf(call = 0): string {
  const params = mockCdp.mock.calls[call][2] as { expression?: string }
  return params?.expression ?? ''
}

describe('in-page 返回列表页 action URL', () => {
  it('recognises the action URL and harmless variants', () => {
    expect(isBackActionUrl(TAOBAO_BACK_ACTION_URL)).toBe(true)
    expect(isBackActionUrl(`${TAOBAO_BACK_ACTION_URL}/`)).toBe(true)
    expect(isBackActionUrl(`${TAOBAO_BACK_ACTION_URL}?from=button`)).toBe(true)
  })

  it('denies every URL under the reserved path but only steps for the exact one', () => {
    expect(isBackActionPath(`${TAOBAO_BACK_ACTION_URL}/extra`)).toBe(true)
    expect(isBackActionUrl(`${TAOBAO_BACK_ACTION_URL}/extra`)).toBe(false)
    for (const raw of [
      'https://s.taobao.com/', 'https://s.taobao.com/search?q=cover',
      'https://item.taobao.com/__scd_list_back__', 'http://s.taobao.com/__scd_list_back__',
      'https://s.taobao.com.evil.example/__scd_list_back__',
      'https://s.taobao.com:8443/__scd_list_back__', 'https://user:pass@s.taobao.com/__scd_list_back__',
      'https://s.taobao.com/__scd_list_back__#x', '', 'not a url', 42 as unknown as string
    ]) {
      expect(isBackActionPath(raw)).toBe(false)
      expect(isBackActionUrl(raw)).toBe(false)
    }
  })
})

describe('in-page back button injection', () => {
  it('injects a self-healing button that opens the action URL on click', async () => {
    mockCdp.mockClear()
    expect(await injectListBackButton(dbg, () => true, [])).toBe(true)
    const expression = expressionOf()
    expect(expression).toContain('__scd_taobao_list_back__')
    expect(expression).toContain(TAOBAO_BACK_ACTION_URL)
    expect(expression).toContain('MutationObserver')
    expect(expression).toContain('document.body')
    // Execute the real expression: a click must reach window.open.
    const dom = new JSDOM('<!doctype html><body><div id="root">page</div></body>', { runScripts: 'outside-only' })
    const open = vi.fn()
    Object.defineProperty(dom.window, 'open', { value: open, writable: true })
    dom.window.eval(expression)
    const button = dom.window.document.getElementById('__scd_taobao_list_back__')
    expect(button?.textContent).toContain('返回列表页')
    button?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    expect(open).toHaveBeenCalledWith(TAOBAO_BACK_ACTION_URL, '_blank')
    // A SPA render wiping the body is repaired by the observer.
    ;(dom.window.document.getElementById('root') as HTMLElement).innerHTML = '<div>detail</div>'
    button?.remove()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(dom.window.document.getElementById('__scd_taobao_list_back__')).not.toBeNull()
    dom.window.close()
  })

  it('removes the button and disconnects the observer', async () => {
    mockCdp.mockClear()
    await removeListBackButton(dbg)
    expect(expressionOf()).toContain('disconnect()')
    expect(expressionOf()).toContain('btn.remove()')
  })

  it('retries a deferred injection and stops when ownership is lost', async () => {
    mockCdp.mockClear()
    mockCdp.mockResolvedValueOnce({ result: { value: { ok: false, reason: 'no-body' } } })
    expect(await injectListBackButton(dbg, () => true, [0])).toBe(true)
    expect(mockCdp).toHaveBeenCalledTimes(2)
    mockCdp.mockClear()
    let owned = true
    mockCdp.mockImplementationOnce(async () => { owned = false; return { result: { value: { ok: false } } } })
    expect(await injectListBackButton(dbg, () => owned, [0])).toBe(false)
    expect(mockCdp).toHaveBeenCalledTimes(1)
  })

  it('skips a detached debugger and swallows CDP failures', async () => {
    mockAttached.mockReturnValueOnce(false)
    expect(await injectListBackButton(dbg, () => true, [])).toBe(false)
    mockCdp.mockRejectedValueOnce(new Error('view gone'))
    expect(await injectListBackButton(dbg, () => true, [])).toBe(false)
    mockCdp.mockRejectedValueOnce(new Error('target swapped'))
    expect(await injectListBackButton(dbg, () => true, [0])).toBe(true)
    await expect(removeListBackButton(dbg)).resolves.toBeUndefined()
  })
})

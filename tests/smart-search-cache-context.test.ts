import { describe, it, expect, vi, beforeEach } from 'vitest'
import { smartSearchCacheContext } from '../src/main/queries/smart-search'

const mocks = vi.hoisted(() => ({ getSetting: vi.fn(), proxy: vi.fn() }))
vi.mock('../src/main/settings', () => ({ getSetting: mocks.getSetting }))
vi.mock('../src/main/settings/proxy', () => ({ readSocksProxyAddress: mocks.proxy }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSetting.mockReturnValue(undefined)
  mocks.proxy.mockReturnValue(null)
})

describe('smartSearchCacheContext', () => {
  it('keeps the legacy two-site signature stable', () => {
    expect(smartSearchCacheContext(['kojima', 'cdjapan'])).toBe('kojima+cdjapan')
    expect(smartSearchCacheContext(['kojima'])).toBe('kojima')
  })

  it('adds a stable hash for structured sites', () => {
    const base = smartSearchCacheContext(['mercari'])
    expect(base).toMatch(/^mercari\|jp:[a-f0-9]{10}$/)
    expect(smartSearchCacheContext(['mercari'])).toBe(base)
    expect(smartSearchCacheContext(['surugaya', 'yahoo'])).not.toBe(smartSearchCacheContext(['mercari']))
  })

  it('changes when the proxy or cookies change, without exposing them', () => {
    const before = smartSearchCacheContext(['surugaya'])
    mocks.proxy.mockReturnValue({ host: '127.0.0.1', port: 1080 })
    const proxied = smartSearchCacheContext(['surugaya'])
    expect(proxied).not.toBe(before)
    mocks.getSetting.mockImplementation((key: string) => key === 'smartSearchCookies'
      ? { 'www.suruga-ya.jp': { cf_clearance: 'clearance-value' } }
      : undefined)
    const withCookie = smartSearchCacheContext(['surugaya'])
    expect(withCookie).not.toBe(proxied)
    expect(withCookie).not.toContain('clearance-value')
    expect(withCookie).not.toContain('127.0.0.1')
  })
})

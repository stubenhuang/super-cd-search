import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  SMART_SEARCH_COOKIE_HOSTS, cookieNames, normalizeSmartSearchCookies, parseCookieInput
} from '../src/shared/smart-search-cookies'
import { cookiesForUrl, resolveJpCookies } from '../src/main/jp-market/cookies'
import { readSocksProxyAddress, readSocksProxy, setSocksProxyOverride, clearSocksProxyOverride } from '../src/main/settings/proxy'

const mocks = vi.hoisted(() => ({ getSetting: vi.fn() }))
vi.mock('../src/main/settings', () => ({ getSetting: mocks.getSetting }))

beforeEach(() => {
  vi.clearAllMocks()
  clearSocksProxyOverride()
})

describe('parseCookieInput', () => {
  it('accepts a cookie header, a Cookie: prefix and a JSON object', () => {
    expect(parseCookieInput('cf_clearance=abc; __cf_bm=def')).toEqual({ cf_clearance: 'abc', __cf_bm: 'def' })
    expect(parseCookieInput('Cookie: cf_clearance=abc')).toEqual({ cf_clearance: 'abc' })
    expect(parseCookieInput('{"cf_clearance":"abc","__cf_bm":"def"}')).toEqual({ cf_clearance: 'abc', __cf_bm: 'def' })
  })

  it('drops unsafe names, control characters, country_code and capped entries', () => {
    expect(parseCookieInput('bad name=x; ok=1=2; country_code=JP; \n=bad; ok=1')).toEqual({ ok: '1' })
    expect(parseCookieInput('ok=a\nb')).toEqual({})
    expect(parseCookieInput('{"session":"a; admin=1"}')).toEqual({})
    expect(parseCookieInput('bad=a, other=b')).toEqual({})
    expect(parseCookieInput('token=abc==def')).toEqual({ token: 'abc==def' })
    expect(Object.keys(parseCookieInput(Array.from({ length: 40 }, (_, i) => `n${i}=v`).join('; ')))).toHaveLength(20)
    expect(parseCookieInput('{not json')).toEqual({})
  })
})

describe('normalizeSmartSearchCookies', () => {
  it('whitelists hosts, keys and values without mutating the input', () => {
    const raw = {
      'www.suruga-ya.jp': { cf_clearance: 'abc', 'bad key': 'x', __proto__: 'bad', constructor: 'bad' },
      'unknown.example': { token: 'nope' },
      'jp.mercari.com': 'not an object'
    }
    const snapshot = JSON.parse(JSON.stringify(raw))
    expect(normalizeSmartSearchCookies(raw)).toEqual({ 'www.suruga-ya.jp': { cf_clearance: 'abc' } })
    expect(raw).toEqual(snapshot)
  })

  it('tolerates garbage input and lists names only', () => {
    for (const value of [undefined, null, 42, [], 'x']) expect(normalizeSmartSearchCookies(value)).toEqual({})
    expect(SMART_SEARCH_COOKIE_HOSTS).toContain('www.suruga-ya.jp')
    expect(cookieNames({ 'www.suruga-ya.jp': { cf_clearance: 'abc' } })).toEqual(['cf_clearance'])
    expect(cookieNames({})).toEqual([])
  })
})

describe('jp-market cookie resolution', () => {
  it('scopes cookies to the host and injects the Mercari region cookie', () => {
    const settings = { 'www.suruga-ya.jp': { cf_clearance: 'abc' }, 'jp.mercari.com': { foo: 'bar' } }
    expect(cookiesForUrl(settings, 'https://www.suruga-ya.jp/search')).toEqual({ cf_clearance: 'abc' })
    mocks.getSetting.mockImplementation((key: string) => key === 'smartSearchCookies' ? settings : undefined)
    expect(resolveJpCookies('https://www.suruga-ya.jp/search')).toEqual({ cf_clearance: 'abc' })
    expect(resolveJpCookies('https://jp.mercari.com/item/m1')).toEqual({ foo: 'bar', country_code: 'JP' })
    expect(resolveJpCookies('https://auctions.yahoo.co.jp/search')).toEqual({})
  })
})

describe('readSocksProxy', () => {
  it('reads the encrypted proxy settings or the verification override', () => {
    mocks.getSetting.mockImplementation((key: string) => ({
      proxyEnabled: true, proxyHost: '127.0.0.1', proxyPort: 1080
    } as Record<string, unknown>)[key])
    expect(readSocksProxy()).toEqual({ server: 'socks5://127.0.0.1:1080' })
    expect(readSocksProxyAddress()).toEqual({ host: '127.0.0.1', port: 1080 })
    setSocksProxyOverride(null)
    expect(readSocksProxy()).toBeNull()
    setSocksProxyOverride({ server: 'socks5://10.0.0.1:8080' })
    expect(readSocksProxyAddress()).toEqual({ host: '10.0.0.1', port: 8080 })
  })
})

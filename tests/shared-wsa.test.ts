import { describe, it, expect } from 'vitest'
import {
  DEFAULT_WSA_SITES,
  DEFAULT_WSA_SETTINGS,
  MAX_WSA_SITES,
  isHostAllowed,
  parseWsaSites,
  resolveWsaSettings
} from '../src/shared/wsa'

describe('WSA site defaults', () => {
  it('uses the five exact scraper hostnames', () => {
    expect(DEFAULT_WSA_SITES).toEqual([
      'kojimarokuon.com', 'www.hmv.co.jp', 'shopping.yahoo.co.jp',
      'www.cdjapan.co.jp', 'tower.jp'
    ])
    expect(DEFAULT_WSA_SETTINGS.sites).toBe(DEFAULT_WSA_SITES.join('\n'))
    expect(MAX_WSA_SITES).toBe(5)
    expect(parseWsaSites(DEFAULT_WSA_SETTINGS.sites)).toEqual([...DEFAULT_WSA_SITES])
  })
})

describe('parseWsaSites', () => {
  it('accepts mixed separators, URLs, ports, paths, trailing dots and case', () => {
    expect(parseWsaSites(' https://WWW.HMV.CO.JP/path?q=1, http://tower.jp:8080/x ;  KojimaRokuon.com.\n、shopping.yahoo.co.jp|www.cdjapan.co.jp '))
      .toEqual(['www.hmv.co.jp', 'tower.jp', 'kojimarokuon.com', 'shopping.yahoo.co.jp', 'www.cdjapan.co.jp'])
  })

  it('deduplicates by first occurrence and caps at MAX_WSA_SITES', () => {
    expect(parseWsaSites('a.com\na.com\nb.com\nc.com\nd.com\ne.com\nf.com'))
      .toEqual(['a.com', 'b.com', 'c.com', 'd.com', 'e.com'])
  })

  it('never emits exclusion syntax or a value with a colon / slash', () => {
    const sites = parseWsaSites('Site=exclude:qq.com|sohu.com\ntower.jp')
    expect(sites).toEqual(['sohu.com', 'tower.jp'])
    expect(sites.join('|')).not.toMatch(/[/:]/)
  })

  it.each([
    '127.0.0.1', 'localhost', 'a', '*.com', 'a_b.com', '日本語.jp',
    'user@host.com', 'javascript:alert(1)', '-bad.com', 'bad-.com', 'a..com',
    'https://evil.com@good.com/x', 'evil.com\\path'
  ])('rejects unsafe or invalid host %s', value => {
    expect(parseWsaSites(value)).toEqual([])
  })

  it('drops invalid hostnames but keeps valid neighbours', () => {
    expect(parseWsaSites('localhost, tower.jp, 127.0.0.1, www.hmv.co.jp'))
      .toEqual(['tower.jp', 'www.hmv.co.jp'])
  })

  it('returns empty for non-string input and truncates overlength text', () => {
    expect(parseWsaSites(undefined)).toEqual([])
    expect(parseWsaSites(['tower.jp'])).toEqual([])
    expect(parseWsaSites('x'.repeat(2500))).toEqual([])
    expect(parseWsaSites(`${'x'.repeat(1995)}\ntower.jp`)).toEqual([])
  })
})

describe('probe candidates', () => {
  it('returns an ordered list of single hostnames, never a joined Site value', () => {
    expect(parseWsaSites('')).toEqual([])
    expect(parseWsaSites('   \n , | ')).toEqual([])
    expect(parseWsaSites('localhost')).toEqual([])
    expect(parseWsaSites(null)).toEqual([])
    for (const site of parseWsaSites(DEFAULT_WSA_SETTINGS.sites)) {
      expect(site).not.toMatch(/[|/:]/)
    }
  })
})

describe('resolveWsaSettings', () => {
  it('fills defaults but preserves an explicitly cleared site list', () => {
    expect(resolveWsaSettings()).toEqual(DEFAULT_WSA_SETTINGS)
    expect(resolveWsaSettings({ apiKey: 'sk-test' })).toEqual({ ...DEFAULT_WSA_SETTINGS, apiKey: 'sk-test' })
    expect(resolveWsaSettings({ sites: '' }).sites).toBe('')
    expect(parseWsaSites(resolveWsaSettings({ sites: '' }).sites)).toEqual([])
  })

  it('falls back for malformed scalars and clips overlength text', () => {
    expect(resolveWsaSettings({ apiKey: 42 } as never).apiKey).toBe('')
    expect(resolveWsaSettings({ sites: null } as never).sites).toBe(DEFAULT_WSA_SETTINGS.sites)
    expect(resolveWsaSettings({ sites: 'x'.repeat(2500) }).sites).toHaveLength(2000)
    expect(resolveWsaSettings(null)).toEqual(DEFAULT_WSA_SETTINGS)
  })
})

describe('isHostAllowed', () => {
  const sites = ['www.hmv.co.jp', 'tower.jp']

  it('matches exact hostnames and subdomains only', () => {
    expect(isHostAllowed('https://www.hmv.co.jp/product/1', sites)).toBe(true)
    expect(isHostAllowed('https://item.tower.jp/2', sites)).toBe(true)
    expect(isHostAllowed('https://WWW.HMV.CO.JP/3', sites)).toBe(true)
    expect(isHostAllowed('https://evilwww.hmv.co.jp/4', sites)).toBe(false)
    expect(isHostAllowed('https://hmv.co.jp/5', sites)).toBe(false)
    expect(isHostAllowed('https://apple.co/6', sites)).toBe(false)
  })

  it('rejects missing, malformed URLs and an empty allowlist', () => {
    expect(isHostAllowed(null, sites)).toBe(false)
    expect(isHostAllowed('not a url', sites)).toBe(false)
    expect(isHostAllowed('https://tower.jp/1', [])).toBe(false)
  })
})

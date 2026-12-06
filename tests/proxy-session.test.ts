import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { session } from 'electron'
import { setSetting, deleteSetting } from '../src/main/settings'
import {
  socksProxySignature,
  setSocksProxyOverride,
  clearSocksProxyOverride,
  readSocksProxy
} from '../src/main/settings/proxy'
import {
  applyProxyToSession,
  proxyFetch,
  proxySession,
  ProxySessionError
} from '../src/main/network/proxy-session'

const sessionStub = session.fromPartition('app-proxy', { cache: false })
const sessionFetchMock = sessionStub.fetch as unknown as ReturnType<typeof vi.fn>

function enableProxy(port = 1080) {
  setSetting('proxyEnabled', true)
  setSetting('proxyHost', '127.0.0.1')
  setSetting('proxyPort', port)
}

/** A fresh object also gives each case a fresh WeakMap entry. */
function fakeSession() {
  return {
    setProxy: vi.fn(async () => {}),
    closeAllConnections: vi.fn(async () => {})
  }
}

beforeEach(() => {
  sessionFetchMock.mockReset()
  vi.mocked(sessionStub.setProxy).mockClear().mockResolvedValue(undefined)
  vi.mocked(sessionStub.closeAllConnections).mockClear().mockResolvedValue(undefined)
  vi.mocked(session.fromPartition).mockClear()
})

afterEach(() => {
  clearSocksProxyOverride()
  deleteSetting('proxyEnabled')
  deleteSetting('proxyHost')
  deleteSetting('proxyPort')
})

describe('socksProxySignature', () => {
  it('returns direct when the setting is off', () => {
    expect(socksProxySignature()).toBe('direct')
    expect(readSocksProxy()).toBeNull()
  })

  it('returns a socks5 URL when the setting is on', () => {
    enableProxy(1080)
    expect(socksProxySignature()).toBe('socks5://127.0.0.1:1080')
    expect(readSocksProxy()).toEqual({ server: 'socks5://127.0.0.1:1080' })
  })

  it('lets verification overrides take precedence, including forced direct', () => {
    enableProxy()
    setSocksProxyOverride({ server: 'socks5://10.0.0.1:9000' })
    expect(socksProxySignature()).toBe('socks5://10.0.0.1:9000')

    setSocksProxyOverride(null)
    expect(socksProxySignature()).toBe('direct')

    clearSocksProxyOverride()
    expect(socksProxySignature()).toBe('socks5://127.0.0.1:1080')
  })
})

describe('applyProxyToSession', () => {
  it('sets socks5 rules when the proxy is enabled', async () => {
    enableProxy()
    const ses = fakeSession()

    await applyProxyToSession(ses, 'test')

    expect(ses.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1080'
    })
    expect(ses.closeAllConnections).not.toHaveBeenCalled()
  })

  it('clears rules with an empty config instead of forcing direct mode', async () => {
    const ses = fakeSession()

    await applyProxyToSession(ses, 'test')

    expect(ses.setProxy).toHaveBeenCalledWith({})
    expect(ses.setProxy).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'direct' })
    )
  })

  it('closes pooled connections only when the signature changes', async () => {
    enableProxy(1080)
    const ses = fakeSession()
    await applyProxyToSession(ses, 'test')

    enableProxy(1081)
    await applyProxyToSession(ses, 'test')
    expect(ses.closeAllConnections).toHaveBeenCalledTimes(1)
    expect(ses.setProxy).toHaveBeenLastCalledWith({
      mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1081'
    })

    await applyProxyToSession(ses, 'test')
    expect(ses.setProxy).toHaveBeenCalledTimes(2)
    expect(ses.closeAllConnections).toHaveBeenCalledTimes(1)
  })

  it('de-duplicates concurrent applies', async () => {
    enableProxy(1082)
    const ses = fakeSession()

    await Promise.all([
      applyProxyToSession(ses, 'a'),
      applyProxyToSession(ses, 'b')
    ])

    expect(ses.setProxy).toHaveBeenCalledTimes(1)
  })

  it('fails closed and retries after a setProxy failure', async () => {
    enableProxy(1083)
    const ses = fakeSession()
    ses.setProxy.mockRejectedValueOnce(new Error('proxy refused'))

    await expect(applyProxyToSession(ses, 'test'))
      .rejects.toMatchObject({ name: 'ProxySessionError', code: 'ERR_PROXY_CONFIG_FAILED' })
    expect(ses.setProxy).toHaveBeenCalledTimes(1)

    await expect(applyProxyToSession(ses, 'test')).resolves.toBeUndefined()
    expect(ses.setProxy).toHaveBeenCalledTimes(2)
  })
})

describe('proxyFetch', () => {
  it('uses the isolated session and passes the fetch init through', async () => {
    enableProxy(1084)
    const response = new Response('ok', { status: 200 })
    sessionFetchMock.mockResolvedValue(response)

    const result = await proxyFetch('https://api.example.test/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
      signal: new AbortController().signal
    })

    expect(result).toBe(response)
    expect(session.fromPartition).toHaveBeenCalledWith('app-proxy', { cache: false })
    expect(proxySession()).toBe(sessionStub)
    expect(sessionStub.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:1084'
    })
    expect((sessionStub.setProxy as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0])
      .toBeLessThan(sessionFetchMock.mock.invocationCallOrder[0])
    expect(sessionFetchMock.mock.calls[0][0]).toBe('https://api.example.test/v1')
    expect(sessionFetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
      credentials: 'omit'
    })
    expect(sessionFetchMock.mock.calls[0][1].signal).toBeDefined()
    expect(sessionFetchMock.mock.calls[0][1].agent).toBeUndefined()
  })

  it('propagates a proxy config failure', async () => {
    enableProxy(1085)
    vi.mocked(sessionStub.setProxy).mockRejectedValueOnce(new Error('proxy refused'))

    await expect(proxyFetch('https://api.example.test/v1'))
      .rejects.toBeInstanceOf(ProxySessionError)
    expect(sessionFetchMock).not.toHaveBeenCalled()
  })
})

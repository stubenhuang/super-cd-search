import { session, type Session, type ProxyConfig } from 'electron'
import { logger } from '../logger'
import { errorMessage } from '../../shared/utils'
import { socksProxySignature } from '../settings/proxy'

/**
 * Main-process fetches cannot use `socks-proxy-agent`: Node's `fetch` ignores the
 * `agent` option (undici only accepts a `dispatcher`). Electron's `ses.fetch`
 * uses Chrome's network stack, which honours `Session.setProxy`. A dedicated
 * in-memory partition keeps this egress isolated from the renderer's default
 * session, so only the callers of `proxyFetch` use the app's SOCKS setting.
 */
const PROXY_PARTITION = 'app-proxy'
const DIRECT_SIGNATURE = 'direct'

type ProxyTarget = Pick<Session, 'setProxy' | 'closeAllConnections'>

interface AppliedProxy {
  /** Signature this session was last successfully configured with. */
  signature: string
  /** In-flight apply shared by concurrent callers. */
  pending?: Promise<void>
}

const applied = new WeakMap<object, AppliedProxy>()
let cachedSession: Session | null = null

/** Lazy so Vitest mocks / stubbed modules never touch Electron's session API. */
export function proxySession(): Session {
  if (!cachedSession) cachedSession = session.fromPartition(PROXY_PARTITION, { cache: false })
  return cachedSession
}

/** Fail closed: a broken proxy config must never silently fall back to direct. */
export class ProxySessionError extends Error {
  readonly code = 'ERR_PROXY_CONFIG_FAILED'

  constructor(message: string) {
    super(message)
    this.name = 'ProxySessionError'
  }
}

/**
 * Align one session with the current setting. The signature is re-read on every
 * call, so changing the setting takes effect on the next operation without an
 * event bus; concurrent callers share the in-flight apply.
 */
export async function applyProxyToSession(ses: ProxyTarget, tag: string): Promise<void> {
  const signature = socksProxySignature()
  const state = applied.get(ses)
  if (state?.pending) return state.pending
  if (state?.signature === signature) return

  const run = (async () => {
    // Pooled sockets opened through the previous proxy would otherwise be reused.
    if (state) await ses.closeAllConnections()
    // `socks=host:port` means SOCKS4; `mode: 'direct'` would override the
    // system proxy, so clearing uses an empty config instead.
    const config: ProxyConfig = signature === DIRECT_SIGNATURE
      ? {}
      : { mode: 'fixed_servers', proxyRules: signature }
    await ses.setProxy(config)
    logger.debug('proxy.session', 'proxy applied', { tag, signature })
  })()

  applied.set(ses, { signature: '', pending: run })
  try {
    await run
    applied.set(ses, { signature })
  } catch (err) {
    // Leave no cached signature, so the next operation retries the apply.
    applied.delete(ses)
    logger.warn('proxy.session', 'proxy apply failed', {
      tag, signature, error: errorMessage(err)
    })
    throw new ProxySessionError(`SOCKS 代理配置失败：${errorMessage(err)}`)
  }
}

/** Fetch through the isolated proxy session; API-compatible with Node's fetch. */
export async function proxyFetch(input: string | Request, init?: RequestInit): Promise<Response> {
  const ses = proxySession()
  await applyProxyToSession(ses, 'node-api')
  return ses.fetch(input, { credentials: 'omit', ...init })
}

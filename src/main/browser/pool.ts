import { type Browser, type Page } from 'puppeteer'
import { puppeteer } from './puppeteer'
import { findChromeExecutable } from './chrome-path'
import { generateFingerprint, type Fingerprint } from './fingerprint'
import { readSocksProxy } from '../settings/proxy'
import { logger } from '../logger'
import { errorMessage } from '../../shared/utils'

const DEFAULT_GROUP = 'default'
const DEFAULT_QUOTA = 3
/**
 * Independent Chrome slots per 智能搜索 web site. Only the smart-search
 * pipeline uses the browser pool; the official-API / Apify channels are plain
 * HTTP and never occupy a slot. Keeping one group per site means a busy site
 * can never make the other site wait for a browser.
 */
const GROUP_QUOTAS: Record<string, number> = {
  [DEFAULT_GROUP]: DEFAULT_QUOTA,
  kojima: 2,
  cdjapan: 2,
  // Structured sites use their own shared Playwright browser; these slots are
  // only a defensive fallback for a Puppeteer detail-page fetch.
  surugaya: 1,
  yahoo: 1,
  yahoo_closed: 1,
  mercari: 1
}

function quotaFor(key: string): number {
  return GROUP_QUOTAS[key] ?? DEFAULT_QUOTA
}

// Resource types that are never needed for scraping: the cover URL is read
// from the DOM attribute, so the actual bytes can be skipped.
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font'])

// A 1x1 transparent GIF served in place of real images. Aborting the request
// instead would make <img> elements fire their `onerror` handler — some
// retailers use it to swap the cover `src` for a placeholder, corrupting the
// URL we later read from the DOM. Responding with a valid image keeps the
// original `src` attribute intact.
const EMPTY_IMAGE_BODY = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
)

interface BrowserInstance {
  browser: Browser
  fingerprint: Fingerprint
  inUse: boolean
  page: Page | null
}

interface AcquiredInstance {
  browser: Browser
  page: Page
  fingerprint: Fingerprint
}

interface PoolWaiter {
  resolve: (instance: AcquiredInstance) => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
  /** Group this waiter belongs to; never hand it another group's instance. */
  key: string
}

interface PoolGroup {
  key: string
  instances: BrowserInstance[]
  /** Browser launches already in progress but not yet present in `instances`. */
  creatingCount: number
  waitQueue: PoolWaiter[]
}

class BrowserPool {
  /** One independent slot group per pool key. */
  private groups = new Map<string, PoolGroup>()
  /** Global: `closeAll()` invalidates launches from every group at once. */
  private generation = 0

  private getGroup(key: string): PoolGroup {
    let group = this.groups.get(key)
    if (!group) {
      group = { key, instances: [], creatingCount: 0, waitQueue: [] }
      this.groups.set(key, group)
    }
    return group
  }

  async acquire(signal?: AbortSignal, key: string = DEFAULT_GROUP): Promise<AcquiredInstance> {
    if (signal?.aborted) throw this.abortError()
    const group = this.getGroup(key)
    const available = group.instances.find(i => !i.inUse)

    if (available) {
      logger.debug('browser.pool', 'reusing available instance', { key, activeInstances: group.instances.length, queueLength: group.waitQueue.length })
      available.inUse = true
      try {
        const page = available.page ?? await this.createPage(available)
        available.page = page
        return { browser: available.browser, page, fingerprint: available.fingerprint }
      } catch (err) {
        // With only two slots per site, a leaked `inUse` would starve the group.
        available.inUse = false
        throw err
      }
    }

    // Reserve the slot before awaiting Chrome startup. Without the reservation,
    // several concurrent callers can all observe `instances.length === 0` and
    // launch well beyond the group's quota.
    if (group.instances.length + group.creatingCount < quotaFor(key)) {
      group.creatingCount++
      logger.debug('browser.pool', 'creating new browser instance', {
        key,
        activeInstances: group.instances.length,
        creatingInstances: group.creatingCount,
        maxConcurrent: quotaFor(key)
      })
      const generation = this.generation
      try {
        const instance = await this.createInstance()
        try {
          const page = await this.createPage(instance)
          if (generation !== this.generation) throw new Error('Browser pool closed')
          if (signal?.aborted) throw this.abortError()
          instance.page = page
          instance.inUse = true
          // A concurrent closeAll clears the map; re-create the group only when
          // it is still live (the generation check above already guards launches).
          this.getGroup(key).instances.push(instance)
          return { browser: instance.browser, page, fingerprint: instance.fingerprint }
        } catch (err) {
          await instance.browser.close().catch(() => {})
          throw err
        }
      } finally {
        group.creatingCount--
        this.fillAvailableCapacity(group)
      }
    }

    logger.debug('browser.pool', 'all instances busy, queueing acquire', { key, activeInstances: group.instances.length, queueLength: group.waitQueue.length })
    return new Promise((resolve, reject) => {
      const waiter: PoolWaiter = { resolve, reject, signal, key }
      if (signal) {
        waiter.onAbort = () => {
          const queue = this.groups.get(key)?.waitQueue
          const index = queue?.indexOf(waiter) ?? -1
          if (queue && index >= 0) queue.splice(index, 1)
          reject(this.abortError())
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      group.waitQueue.push(waiter)
    })
  }

  async release(browser: Browser, page: Page): Promise<void> {
    // Reuse the page instead of closing it: creating/destroying a page on every
    // lookup is wasted Chromium IPC. Only page-level state that persists across
    // navigations (extra HTTP headers) needs resetting.
    await this.resetPage(page)

    let key: string | undefined
    let instance: BrowserInstance | undefined
    for (const [groupKey, group] of this.groups) {
      const found = group.instances.find(i => i.browser === browser)
      if (found) {
        key = groupKey
        instance = found
        break
      }
    }
    if (!instance || !key) {
      logger.debug('browser.pool', 'release for unknown instance', { groupCount: this.groups.size })
      return
    }

    const group = this.groups.get(key)!
    instance.inUse = false

    if (group.waitQueue.length > 0) {
      const waiter = this.takeNextWaiter(group)
      if (waiter) {
        logger.debug('browser.pool', 'handing released instance to queued waiter', { key, queueLength: group.waitQueue.length })
        instance.inUse = true
        waiter.resolve({ browser: instance.browser, page, fingerprint: instance.fingerprint })
      }
    } else {
      logger.debug('browser.pool', 'instance released', { key, activeInstances: group.instances.length, queueLength: group.waitQueue.length })
    }
  }

  /**
   * Launch one idle Chrome per site group at startup. A cold Chrome launch used
   * to compete with the HTTP searches for the first query's channel deadline.
   * Fire-and-forget: an unavailable Chrome must never delay app readiness.
   */
  warmup(keys: readonly string[]): void {
    for (const key of keys) {
      void this.acquire(undefined, key)
        .then(async ({ browser, page }) => { await this.release(browser, page) })
        .catch(err => logger.warn('browser.pool', 'warmup failed', { key, error: errorMessage(err) }))
    }
  }

  async closeAll(): Promise<void> {
    const groups = [...this.groups.values()]
    const instances = groups.flatMap(group => group.instances)
    const waiters = groups.flatMap(group => group.waitQueue)
    logger.debug('browser.pool', 'closing all browser instances', { activeInstances: instances.length, groupCount: groups.length })
    this.generation++
    await Promise.all(instances.map(i => i.browser.close()))
    waiters.forEach(w => {
      this.removeAbortListener(w)
      w.reject(new Error('Browser pool closed'))
    })
    this.groups.clear()
  }

  /** Retry queued callers of one group when a failed launch opens a slot. */
  private fillAvailableCapacity(group: PoolGroup): void {
    while (
      group.waitQueue.length > 0 &&
      group.instances.length + group.creatingCount < quotaFor(group.key)
    ) {
      const waiter = this.takeNextWaiter(group)
      if (!waiter) return
      void this.acquire(waiter.signal, waiter.key).then(waiter.resolve, waiter.reject)
    }
  }

  private takeNextWaiter(group: PoolGroup): PoolWaiter | undefined {
    let waiter: PoolWaiter | undefined
    while ((waiter = group.waitQueue.shift())) {
      this.removeAbortListener(waiter)
      if (!waiter.signal?.aborted) return waiter
      waiter.reject(this.abortError())
    }
    return undefined
  }

  private removeAbortListener(waiter: PoolWaiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
  }

  private abortError(): Error {
    const error = new Error('Aborted')
    error.name = 'AbortError'
    return error
  }

  private async createInstance(): Promise<BrowserInstance> {
    const fingerprint = generateFingerprint()
    const args = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--disable-gpu'
    ]

    const proxy = readSocksProxy()
    if (proxy) {
      args.push(`--proxy-server=${proxy.server}`)
      logger.debug('browser.pool', 'launching browser with SOCKS proxy')
    }

    // Prefer a system Chrome/Edge install so headless scraping works even when
    // the bundled puppeteer Chromium is not shipped with the packaged app.
    // Fall back to puppeteer's default Chromium when no system browser exists.
    const chromePath = findChromeExecutable()
    logger.debug('browser.pool', 'launching browser', { chromePath: chromePath ?? 'puppeteer-bundled' })
    const browser = await puppeteer.launch({
      headless: true,
      ...(chromePath ? { executablePath: chromePath } : {}),
      args
    })

    return { browser, fingerprint, inUse: false, page: null }
  }

  /**
   * Reset page-level state that persists across navigations. Extra HTTP headers
   * set by one platform would otherwise leak into the next platform's requests
   * and pollute its fingerprint.
   */
  private async resetPage(page: Page): Promise<void> {
    await page.setExtraHTTPHeaders({}).catch(() => {})
  }

  private async applyFingerprint(page: Page, fingerprint: Fingerprint): Promise<void> {
    await page.setUserAgent(fingerprint.userAgent)
    await page.setViewport(fingerprint.viewport)

    await page.evaluateOnNewDocument((webgl) => {
      const getParameter = WebGLRenderingContext.prototype.getParameter
      WebGLRenderingContext.prototype.getParameter = function(parameter) {
        if (parameter === 37445) return webgl.vendor
        if (parameter === 37446) return webgl.renderer
        return getParameter.call(this, parameter)
      }
    }, fingerprint.webgl)
  }

  private async createPage(instance: BrowserInstance): Promise<Page> {
    const page = await instance.browser.newPage()
    await this.applyFingerprint(page, instance.fingerprint)
    await this.configurePage(page)
    return page
  }

  private async configurePage(page: Page): Promise<void> {
    await page.setRequestInterception(true)
    page.on('request', (request) => {
      const type = request.resourceType()
      if (type === 'image') {
        request.respond({
          status: 200,
          contentType: 'image/gif',
          body: EMPTY_IMAGE_BODY
        }).catch(() => {})
      } else if (BLOCKED_RESOURCE_TYPES.has(type)) {
        request.abort().catch(() => {})
      } else {
        request.continue().catch(() => {})
      }
    })
  }
}

export const browserPool = new BrowserPool()

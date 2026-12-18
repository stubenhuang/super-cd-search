import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { QueryResult } from '../src/shared/types'
import { TAOBAO_CANDIDATE_ITEMS } from '../src/shared/taobao-search'

const mocks = vi.hoisted(() => ({
  ensureReady: vi.fn(async () => {}),
  navigate: vi.fn(async () => {}),
  refreshCapture: vi.fn(async () => true),
  confirmImageSearch: vi.fn(async () => true),
  armCapture: vi.fn(),
  markResultPage: vi.fn(),
  disarmCapture: vi.fn(),
  mockBroadcast: vi.fn(),
  injectFile: vi.fn(async () => true),
  capture: vi.fn(),
  getTaobaoSession: vi.fn(),
  getResultPageUrl: vi.fn(() => 'https://s.taobao.com/search?mock=1'),
  waitForImageSlot: vi.fn(async () => {}),
  markImageSearchStarted: vi.fn(),
  loadTaobaoCover: vi.fn(),
  createRiskGuard: vi.fn(),
  waitForActiveTaobaoRisk: vi.fn(async () => {}),
  waitForRiskRecovery: vi.fn(async () => {}),
  isTaobaoVerificationActive: vi.fn(() => false),
  itemsToQueryResult: vi.fn()
}))

vi.mock('../src/main/window-broadcast', () => ({ broadcastToWindows: mocks.mockBroadcast }))
vi.mock('../src/main/taobao-search/session-view', () => ({
  getTaobaoSession: mocks.getTaobaoSession
}))
vi.mock('../src/main/taobao-search/queue', () => ({
  waitForImageSlot: mocks.waitForImageSlot,
  markImageSearchStarted: mocks.markImageSearchStarted
}))
vi.mock('../src/main/taobao-search/image-payload', () => ({
  loadTaobaoCover: mocks.loadTaobaoCover,
  cropToSquareJpeg: vi.fn()
}))
vi.mock('../src/main/taobao-search/risk', () => ({
  createRiskGuard: mocks.createRiskGuard,
  waitForActiveTaobaoRisk: mocks.waitForActiveTaobaoRisk,
  waitForRiskRecovery: mocks.waitForRiskRecovery,
  isTaobaoVerificationActive: mocks.isTaobaoVerificationActive,
  TaobaoChallengeError: class extends Error {}
}))
vi.mock('../src/main/taobao-search/clean', () => ({
  itemsToQueryResult: mocks.itemsToQueryResult
}))

import { runTaobaoSearch, TAOBAO_CACHE_CONTEXT } from '../src/main/taobao-search/search'
import { runImageStage } from '../src/main/taobao-search/image'
import { buildTaobaoSearchContext } from '../src/main/taobao-search/context'
import type { TaobaoItem } from '../src/main/taobao-search/items'

const COVER = 'https://img.discogs.com/cover.jpg'

function context(coverUrl: string | null = COVER) {
  return buildTaobaoSearchContext('UICD-6234', coverUrl
    ? [{ platform: 'discogs', name: null, artist: null, priceMin: 20, priceMax: 30,
        coverUrl, link: null, status: 'found' }]
    : [])
}

function item(id: string): TaobaoItem {
  return {
    title: `CD ${id}`, itemId: id, priceCNY: 150, picUrl: null, shopName: null,
    paidCount: null, url: null, stage: 'image:pailitao', editionScore: 0,
    priceMedianCNY: null, priceAvgCNY: null, anchorCNY: null
  }
}

const foundResult: QueryResult = {
  platform: 'taobao', name: 'CD', artist: null, priceMin: 21, priceMax: 25,
  coverUrl: null, link: null, status: 'found'
}

describe('runTaobaoSearch', () => {
  const dispose = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getTaobaoSession.mockReturnValue({
      ensureReady: mocks.ensureReady,
      navigate: mocks.navigate,
      refreshCapture: mocks.refreshCapture,
      confirmImageSearch: mocks.confirmImageSearch,
      armCapture: mocks.armCapture,
      markResultPage: mocks.markResultPage,
      disarmCapture: mocks.disarmCapture,
      injectFile: mocks.injectFile,
      capture: mocks.capture,
      getResultPageUrl: mocks.getResultPageUrl
    })
    mocks.createRiskGuard.mockReturnValue({ promise: new Promise<never>(() => {}), dispose })
    mocks.loadTaobaoCover.mockResolvedValue({ buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' })
    mocks.capture.mockImplementation(async (req: { settle?: (items: unknown[]) => boolean }, work: () => Promise<void>) => {
      await work()
      req.settle?.([item('123456789')])
      return { items: [item('123456789')], matched: 1, responses: 1, diagnostics: '' }
    })
    mocks.itemsToQueryResult.mockResolvedValue(foundResult)
  })

  it('exports a fixed cache context that isolates the retired Lens cache', () => {
    expect(TAOBAO_CACHE_CONTEXT).toBe('taobao-pailitao-v5')
  })

  it('returns not_found without creating the hidden view when no cover exists', async () => {
    const result = await runTaobaoSearch(context(null))
    expect(result.status).toBe('not_found')
    expect(result.error).toContain('封面')
    expect(mocks.getTaobaoSession).not.toHaveBeenCalled()
    expect(mocks.ensureReady).not.toHaveBeenCalled()
  })

  it('runs the image stage and converts rows into a priced result', async () => {
    const ctx = context()
    const result = await runTaobaoSearch(ctx)
    expect(mocks.ensureReady).toHaveBeenCalledTimes(1)
    expect(mocks.markResultPage).toHaveBeenCalledWith('UICD-6234')
    expect(mocks.armCapture).toHaveBeenCalledWith('UICD-6234')
    expect(mocks.disarmCapture).toHaveBeenCalled()
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(mocks.mockBroadcast).toHaveBeenCalledWith('taobao:list:close-view')
    expect(mocks.injectFile).toHaveBeenCalledTimes(1)
    expect(mocks.itemsToQueryResult).toHaveBeenCalledWith(
      [expect.objectContaining({ itemId: '123456789' })], ctx, 'https://s.taobao.com/search?mock=1')
    expect(result).toEqual(foundResult)
    expect(dispose).toHaveBeenCalled()
  })

  it('passes null when the 拍立淘 result page has not landed yet', async () => {
    mocks.getResultPageUrl.mockReturnValueOnce(null)
    const ctx = context()
    const result = await runTaobaoSearch(ctx)
    expect(mocks.itemsToQueryResult).toHaveBeenCalledWith(
      [expect.objectContaining({ itemId: '123456789' })], ctx, null)
    expect(result).toEqual(foundResult)
  })

  it('uses image-stage pacing only for a real upload', async () => {
    await runTaobaoSearch(context())
    expect(mocks.waitForImageSlot).toHaveBeenCalledTimes(1)
    expect(mocks.markImageSearchStarted).toHaveBeenCalledTimes(1)
  })

  it('waits out a login dialog raised before the risk guard exists', async () => {
    const ctx = context()
    const result = await runTaobaoSearch(ctx)
    expect(mocks.waitForActiveTaobaoRisk).toHaveBeenCalledTimes(1)
    expect(mocks.waitForActiveTaobaoRisk.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.createRiskGuard.mock.invocationCallOrder[0])
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(result).toEqual(foundResult)
  })

  it('retries instead of caching zero rows from a stage that ran under a dialog', async () => {
    mocks.isTaobaoVerificationActive.mockReturnValueOnce(true).mockReturnValue(false)
    const result = await runTaobaoSearch(context())
    expect(mocks.waitForRiskRecovery).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledTimes(2)
    expect(mocks.itemsToQueryResult).toHaveBeenCalledTimes(1)
    expect(result).toEqual(foundResult)
  })

  it('fails as a challenge when both attempts settle under an active dialog', async () => {
    mocks.isTaobaoVerificationActive.mockReturnValue(true)
    await expect(runTaobaoSearch(context())).rejects.toBeInstanceOf(Error)
    expect(mocks.waitForRiskRecovery).toHaveBeenCalledTimes(1)
    expect(mocks.itemsToQueryResult).not.toHaveBeenCalled()
  })
})

describe('runImageStage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadTaobaoCover.mockResolvedValue({ buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' })
    mocks.capture.mockImplementation(async (req: { settle?: (items: unknown[]) => boolean }, work: () => Promise<void>) => {
      await work()
      req.settle?.([item('123456789')])
      return { items: [item('123456789')], matched: 1, responses: 1, diagnostics: '' }
    })
  })

  const session = () => ({
    ensureReady: mocks.ensureReady,
    navigate: mocks.navigate,
    capture: mocks.capture,
    refreshCapture: mocks.refreshCapture,
    injectFile: mocks.injectFile,
    confirmImageSearch: mocks.confirmImageSearch,
    armCapture: mocks.armCapture
  }) as never

  it('returns null and never injects when there is no cover', async () => {
    expect(await runImageStage(context(null), session())).toBeNull()
    expect(mocks.loadTaobaoCover).not.toHaveBeenCalled()
    expect(mocks.capture).not.toHaveBeenCalled()
    expect(mocks.mockBroadcast).not.toHaveBeenCalled()
  })

  it('returns null when cover preprocessing fails', async () => {
    mocks.loadTaobaoCover.mockResolvedValue(null)
    expect(await runImageStage(context(), session())).toBeNull()
    expect(mocks.injectFile).not.toHaveBeenCalled()
  })

  it('navigates, injects and captures 拍立淘 rows', async () => {
    const rows = await runImageStage(context(), session())
    expect(rows).toEqual([item('123456789')])
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(mocks.mockBroadcast).toHaveBeenCalledWith('taobao:list:close-view')
    expect(mocks.injectFile).toHaveBeenCalledWith({ buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' }, undefined)
    const req = mocks.capture.mock.calls[0][0]
    expect(req.timeoutMs).toBeGreaterThan(0)
    expect(req.maxItems).toBe(TAOBAO_CANDIDATE_ITEMS)
    expect(req.parse('', {} as never)).toEqual([])
    expect(mocks.refreshCapture).toHaveBeenCalledTimes(1)
    expect(mocks.confirmImageSearch).toHaveBeenCalledTimes(1)
    expect(mocks.armCapture).toHaveBeenCalledTimes(1)
    expect(mocks.navigate.mock.invocationCallOrder[0]).toBeLessThan(mocks.refreshCapture.mock.invocationCallOrder[0])
  })

  it('does not inject when CDP agents cannot be re-enabled after navigation', async () => {
    mocks.refreshCapture.mockResolvedValue(false)
    await runImageStage(context(), session())
    expect(mocks.injectFile).not.toHaveBeenCalled()
    expect(mocks.confirmImageSearch).not.toHaveBeenCalled()
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * The 拍立淘 queue is a module-level singleton (one hidden view for the whole
 * app). Each case re-imports it through vi.resetModules() so paused flags,
 * pending jobs and the last-image-search timestamp cannot leak between tests.
 */

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('../src/main/logger', () => ({ logger: mockLogger }))

type QueueModule = typeof import('../src/main/taobao-search/queue')

async function freshQueue(): Promise<QueueModule> {
  vi.resetModules()
  return import('../src/main/taobao-search/queue')
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('enqueueTaobaoJob', () => {
  it('runs jobs serially in FIFO order', async () => {
    const q = await freshQueue()
    const events: string[] = []
    let running = 0
    let peak = 0
    const job = (id: string) => q.enqueueTaobaoJob(async () => {
      running++
      peak = Math.max(peak, running)
      events.push(`start-${id}`)
      await new Promise(resolve => setTimeout(resolve, 5))
      events.push(`end-${id}`)
      running--
      return id
    })

    const results = await Promise.all([job('a'), job('b'), job('c')])

    expect(results).toEqual(['a', 'b', 'c'])
    expect(events).toEqual(['start-a', 'end-a', 'start-b', 'end-b', 'start-c', 'end-c'])
    expect(peak).toBe(1)
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: false, paused: false, phaseOne: 0 })
  })

  it('rejects a caller whose signal is already aborted', async () => {
    const q = await freshQueue()
    const controller = new AbortController()
    controller.abort()
    expect(() => q.enqueueTaobaoJob(async () => 'never', controller.signal)).toThrow('Aborted')
    expect(q.taobaoQueueState().pending).toBe(0)
  })

  it('rejects a waiting job whose signal aborts, then keeps serving the queue', async () => {
    const q = await freshQueue()
    let release: () => void = () => {}
    const first = q.enqueueTaobaoJob(() => new Promise<string>(resolve => { release = () => resolve('first') }))
    const controller = new AbortController()
    const second = q.enqueueTaobaoJob(async () => 'second', controller.signal)
    const third = q.enqueueTaobaoJob(async () => 'third')
    const rejection = second.then(
      () => { throw new Error('aborted job should not resolve') },
      err => expect(err).toMatchObject({ name: 'AbortError' })
    )

    // Let the pump's async prologue assign the release handle.
    await flush()
    expect(q.taobaoQueueState().pending).toBe(2)
    controller.abort()
    // A pending job's abort is observed when the pump reaches it.
    release()
    expect(await first).toBe('first')
    await rejection
    expect(await third).toBe('third')
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: false, paused: false, phaseOne: 0 })
  })

  it('propagates a job failure without blocking the next job', async () => {
    const q = await freshQueue()
    const failed = q.enqueueTaobaoJob(async () => { throw new Error('upload failed') })
    await expect(failed).rejects.toThrow('upload failed')
    await expect(q.enqueueTaobaoJob(async () => 'next')).resolves.toBe('next')
    expect(q.taobaoQueueState().active).toBe(false)
  })
})

describe('waitForImageSlot jitter', () => {
  it('does not delay before the first image search', async () => {
    vi.useFakeTimers()
    const q = await freshQueue()
    q.setTaobaoQueueRandom(() => 1)
    await expect(q.waitForImageSlot()).resolves.toBeUndefined()
  })

  it('waits 1500ms for fraction 0 and 3500ms for fraction 1', async () => {
    vi.useFakeTimers()
    const q = await freshQueue()
    q.setTaobaoQueueRandom(() => 0)
    q.markImageSearchStarted()
    let settled = false
    const first = q.waitForImageSlot().then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(1499)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await first
    expect(settled).toBe(true)

    q.setTaobaoQueueRandom(() => 1)
    q.markImageSearchStarted()
    let settledMax = false
    const second = q.waitForImageSlot().then(() => { settledMax = true })
    await vi.advanceTimersByTimeAsync(3499)
    expect(settledMax).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await second
    expect(settledMax).toBe(true)
  })

  it('clamps out-of-range random values into the jitter band', async () => {
    vi.useFakeTimers()
    const q = await freshQueue()
    q.setTaobaoQueueRandom(() => 9)
    q.markImageSearchStarted()
    let settled = false
    const high = q.waitForImageSlot().then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(3500)
    await high
    expect(settled).toBe(true)

    q.setTaobaoQueueRandom(() => -3)
    q.markImageSearchStarted()
    let settledLow = false
    const low = q.waitForImageSlot().then(() => { settledLow = true })
    await vi.advanceTimersByTimeAsync(1500)
    await low
    expect(settledLow).toBe(true)
  })

  it('subtracts already elapsed time from the jitter gap', async () => {
    vi.useFakeTimers()
    const q = await freshQueue()
    q.setTaobaoQueueRandom(() => 0)
    q.markImageSearchStarted()
    await vi.advanceTimersByTimeAsync(1000)
    let settled = false
    const wait = q.waitForImageSlot().then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(499)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await wait
    expect(settled).toBe(true)
  })

  it('stops the jitter wait on abort', async () => {
    vi.useFakeTimers()
    const q = await freshQueue()
    q.setTaobaoQueueRandom(() => 1)
    q.markImageSearchStarted()
    const controller = new AbortController()
    const wait = q.waitForImageSlot(controller.signal)
    const assertion = expect(wait).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await assertion
  })
})

describe('pause / resume / drain', () => {
  it('holds pending jobs while paused and pumps them on resume', async () => {
    const q = await freshQueue()
    q.pauseTaobaoQueue()
    const run = vi.fn(async () => 'done')
    const job = q.enqueueTaobaoJob(run)

    expect(q.taobaoQueueState()).toEqual({ pending: 1, active: false, paused: true, phaseOne: 0 })
    await flush()
    expect(run).not.toHaveBeenCalled()

    q.resumeTaobaoQueue()
    expect(await job).toBe('done')
    expect(run).toHaveBeenCalledTimes(1)
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: false, paused: false, phaseOne: 0 })
    expect(mockLogger.info).toHaveBeenCalledWith('taobao.queue', 'queue resumed')
  })

  it('does not start the next job while a running job is followed by a pause', async () => {
    const q = await freshQueue()
    let release: () => void = () => {}
    const first = q.enqueueTaobaoJob(() => new Promise<string>(resolve => { release = () => resolve('first') }))
    const run = vi.fn(async () => 'second')
    const second = q.enqueueTaobaoJob(run)
    q.pauseTaobaoQueue()
    // Let the pump's async prologue assign the release handle.
    await flush()

    release()
    expect(await first).toBe('first')
    await flush()
    expect(run).not.toHaveBeenCalled()
    expect(q.taobaoQueueState()).toEqual({ pending: 1, active: false, paused: true, phaseOne: 0 })

    q.resumeTaobaoQueue()
    expect(await second).toBe('second')
  })

  it('drains waiters with AbortError and clears the paused flag', async () => {
    const q = await freshQueue()
    let release: () => void = () => {}
    const first = q.enqueueTaobaoJob(() => new Promise<string>(resolve => { release = () => resolve('first') }))
    const second = q.enqueueTaobaoJob(async () => 'second')
    const third = q.enqueueTaobaoJob(async () => 'third')
    const rejections = Promise.all([
      expect(second).rejects.toMatchObject({ name: 'AbortError' }),
      expect(third).rejects.toMatchObject({ name: 'AbortError' })
    ])
    q.pauseTaobaoQueue()
    q.drainTaobaoQueue('batch-end')

    await rejections
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: true, paused: false, phaseOne: 0 })
    expect(mockLogger.debug).toHaveBeenCalledWith('taobao.queue', 'drained pending jobs', {
      reason: 'batch-end', count: 2
    })
    release()
    expect(await first).toBe('first')
  })

  it('treats repeated pause / resume calls as idempotent', async () => {
    const q = await freshQueue()
    q.resumeTaobaoQueue()
    q.pauseTaobaoQueue()
    q.pauseTaobaoQueue()
    expect(q.taobaoQueueState().paused).toBe(true)
    q.resumeTaobaoQueue()
    expect(q.taobaoQueueState().paused).toBe(false)
  })
})

describe('phase-one barrier', () => {
  it('blocks a queued job until the text sources are idle', async () => {
    const q = await freshQueue()
    q.beginPhaseOne()
    const run = vi.fn(async () => 'local')
    const job = q.enqueueTaobaoJob(run)
    expect(q.taobaoQueueState().phaseOne).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(run).not.toHaveBeenCalled()
    expect(q.taobaoQueueState()).toMatchObject({ active: true, pending: 0 })

    q.endPhaseOne()
    expect(await job).toBe('local')
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: false, paused: false, phaseOne: 0 })
  })

  it('clamps endPhaseOne and lets waitForPhaseOneIdle resolve', async () => {
    const q = await freshQueue()
    q.beginPhaseOne()
    q.beginPhaseOne()
    const waiting = q.waitForPhaseOneIdle()
    q.endPhaseOne()
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(q.taobaoQueueState().phaseOne).toBe(1)
    q.endPhaseOne()
    q.endPhaseOne()
    expect(q.taobaoQueueState().phaseOne).toBe(0)
    await waiting
  })

  it('aborts a pending phase-one poll', async () => {
    const q = await freshQueue()
    q.beginPhaseOne()
    const controller = new AbortController()
    const waiting = q.waitForPhaseOneIdle(controller.signal)
    const assertion = expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await assertion
    q.endPhaseOne()
  })
})

describe('batch circuit', () => {
  it('rejects pending jobs and short-circuits new ones after a skip', async () => {
    const q = await freshQueue()
    let release: () => void = () => {}
    const first = q.enqueueTaobaoJob(() => new Promise<string>(resolve => { release = () => resolve('first') }))
    const run = vi.fn(async () => 'second')
    const second = q.enqueueTaobaoJob(run, undefined, 'CAT-2')
    const rejection = expect(second).rejects.toMatchObject({
      name: 'TaobaoChallengeError', message: '已跳过淘宝验证'
    })
    await flush()

    q.blockTaobaoQueue('cancelled', '已跳过淘宝验证')
    expect(q.isTaobaoQueueBlocked()).toBe(true)
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: true, paused: false, phaseOne: 0 })
    await rejection
    expect(run).not.toHaveBeenCalled()
    await expect(q.enqueueTaobaoJob(async () => 'third'))
      .rejects.toMatchObject({ name: 'TaobaoChallengeError', message: '已跳过淘宝验证' })

    // finalize() always resumes; the circuit must still hold the remaining jobs.
    q.resumeTaobaoQueue()
    expect(q.isTaobaoQueueBlocked()).toBe(true)
    release()
    expect(await first).toBe('first')
  })

  it('rejects a job waiting in the prologue when the circuit trips', async () => {
    const q = await freshQueue()
    q.pauseTaobaoQueue()
    const run = vi.fn(async () => 'never')
    const job = q.enqueueTaobaoJob(run)
    await flush()

    q.blockTaobaoQueue('timeout', '等待淘宝验证超时，本次搜索跳过')
    q.resumeTaobaoQueue()

    await expect(job).rejects.toMatchObject({
      name: 'TaobaoChallengeError', message: '等待淘宝验证超时，本次搜索跳过'
    })
    expect(run).not.toHaveBeenCalled()
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: false, paused: false, phaseOne: 0 })
  })

  it('only a fresh batch resets the circuit', async () => {
    const q = await freshQueue()
    q.blockTaobaoQueue('cancelled')
    expect(q.isTaobaoQueueBlocked()).toBe(true)
    q.drainTaobaoQueue('batch-end')
    expect(q.isTaobaoQueueBlocked()).toBe(true)

    q.beginTaobaoBatch()
    expect(q.isTaobaoQueueBlocked()).toBe(false)
    await expect(q.enqueueTaobaoJob(async () => 'next')).resolves.toBe('next')
    expect(q.taobaoQueueState()).toEqual({ pending: 0, active: false, paused: false, phaseOne: 0 })
  })

  it('keeps the first skip message on repeated blocks', async () => {
    const q = await freshQueue()
    q.blockTaobaoQueue('cancelled', '已跳过淘宝验证')
    q.blockTaobaoQueue('timeout', '等待淘宝验证超时')
    expect(mockLogger.info).toHaveBeenCalledWith('taobao.queue', 'queue blocked for batch', {
      reason: 'cancelled', count: 0
    })
    expect(mockLogger.info).toHaveBeenCalledTimes(1)
    await expect(q.enqueueTaobaoJob(async () => 'next'))
      .rejects.toMatchObject({ message: '已跳过淘宝验证' })
  })

  it('exposes the active catalog only while its job runs', async () => {
    const q = await freshQueue()
    let seen: string | null = 'unset'
    let release: () => void = () => {}
    const first = q.enqueueTaobaoJob(
      () => new Promise<string>(resolve => { release = () => resolve('first') }),
      undefined, 'CAT-1'
    )
    const second = q.enqueueTaobaoJob(async () => {
      seen = q.currentTaobaoCatalog()
      return 'second'
    }, undefined, 'CAT-2')
    await flush()
    expect(q.currentTaobaoCatalog()).toBe('CAT-1')

    release()
    expect(await first).toBe('first')
    expect(await second).toBe('second')
    expect(seen).toBe('CAT-2')
    expect(q.currentTaobaoCatalog()).toBeNull()
  })

  it('releases a phase-one prologue job promptly when the circuit trips', async () => {
    const q = await freshQueue()
    q.beginPhaseOne()
    const run = vi.fn(async () => 'never')
    const job = q.enqueueTaobaoJob(run)
    await flush()
    expect(q.taobaoQueueState()).toMatchObject({ active: true, phaseOne: 1 })

    q.blockTaobaoQueue('cancelled', '已跳过淘宝验证')
    q.resumeTaobaoQueue()
    await expect(job).rejects.toMatchObject({ name: 'TaobaoChallengeError' })
    expect(run).not.toHaveBeenCalled()
    q.endPhaseOne()
  })

  it('parks pre-existing jobs during a clear and pumps them after the lock ends', async () => {
    const q = await freshQueue()
    q.pauseTaobaoQueue()
    const run = vi.fn(async () => 'job')
    const job = q.enqueueTaobaoJob(run)
    expect(q.beginTaobaoLoginClear()).toBe(true)
    expect(q.beginTaobaoLoginClear()).toBe(false)
    q.resumeTaobaoQueue()
    await flush()
    expect(run).not.toHaveBeenCalled()
    expect(q.taobaoQueueState().pending).toBe(1)
    expect(q.isTaobaoLoginClearing()).toBe(true)
    q.endTaobaoLoginClear()
    expect(await job).toBe('job')
    expect(run).toHaveBeenCalledTimes(1)
    expect(q.isTaobaoLoginClearing()).toBe(false)
  })

  it('rejects new jobs instead of parking them while a clear owns the session', async () => {
    const q = await freshQueue()
    expect(q.beginTaobaoLoginClear()).toBe(true)
    await expect(q.enqueueTaobaoJob(async () => 'never'))
      .rejects.toMatchObject({ name: 'TaobaoChallengeError', message: '正在清除淘宝搜索登录态' })
    expect(q.taobaoQueueState().pending).toBe(0)
    q.endTaobaoLoginClear()
    expect(await q.enqueueTaobaoJob(async () => 'after')).toBe('after')
  })

  it('advances the batch generation and clears the stale catalog', async () => {
    const q = await freshQueue()
    const before = q.taobaoBatchId()
    let release: () => void = () => {}
    const job = q.enqueueTaobaoJob(
      () => new Promise<string>(resolve => { release = () => resolve('first') }),
      undefined, 'CAT-1'
    )
    await flush()

    q.beginTaobaoBatch()
    expect(q.taobaoBatchId()).toBe(before + 1)
    expect(q.currentTaobaoCatalog()).toBeNull()
    release()
    expect(await job).toBe('first')
  })
})

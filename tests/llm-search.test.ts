import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mocks, applyQueryDefaults, llmJson } from './helpers/llm-query-harness'

vi.mock('../src/main/settings', () => ({ getSetting: mocks.mockGetSetting }))
vi.mock('../src/main/browser/pool', () => ({ browserPool: { acquire: mocks.mockAcquire, release: mocks.mockRelease } }))
vi.mock('../src/main/llm/client', () => ({ LLMClient: class { chat = mocks.mockChat } }))
vi.mock('../src/main/currency', () => ({ convertToUSDWithFallback: mocks.mockConvert }))

import { runLlmSearchQuery } from '../src/main/queries/llm-search'
import { LLM_SEARCH_SOURCE_CONFIGS } from '../src/main/queries/llm-search-sources'

beforeEach(() => { applyQueryDefaults('tower') })
afterEach(() => { vi.useRealTimers() })

describe('runLlmSearchQuery', () => {
  it('aborts before touching the browser when the caller is already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(runLlmSearchQuery('X-1', controller.signal, LLM_SEARCH_SOURCE_CONFIGS.tower))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.mockAcquire).not.toHaveBeenCalled()
  })

  it('turns a whole-chain timeout into a rejection instead of a cached result', async () => {
    vi.useFakeTimers()
    mocks.mockChat.mockReturnValue(new Promise(() => {}))

    const promise = runLlmSearchQuery('X-1', undefined, LLM_SEARCH_SOURCE_CONFIGS.tower)
    promise.catch(() => {})
    await vi.advanceTimersByTimeAsync(95000)
    await expect(promise).rejects.toThrow('LLM search timed out')
  })

  it('keeps going when the CDJapan network-idle wait fails', async () => {
    mocks.mockWaitForNetworkIdle.mockRejectedValue(new Error('network busy'))
    mocks.mockChat.mockResolvedValue({ content: llmJson('cdjapan') })

    const result = await runLlmSearchQuery('X-1', undefined, LLM_SEARCH_SOURCE_CONFIGS.cdjapan)

    expect(result.status).toBe('found')
    expect(mocks.mockRelease).toHaveBeenCalled()
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => ({
  agentCtor: vi.fn(),
  runnerCtor: vi.fn(),
  providerCtor: vi.fn(),
  openaiCtor: vi.fn(),
  toolFn: vi.fn(),
  runFn: vi.fn(),
  closeFn: vi.fn(),
  mockSearchWsa: vi.fn(),
  fetchMock: vi.fn()
}))

vi.mock('@openai/agents', () => {
  class Agent {
    constructor(options: Record<string, unknown>) {
      m.agentCtor(options)
      Object.assign(this, options)
    }
  }
  class Runner {
    constructor(options: Record<string, unknown>) { m.runnerCtor(options) }
    run(agent: unknown, input: unknown, options: unknown) { return m.runFn(agent, input, options) }
  }
  class OpenAIProvider {
    constructor(options: Record<string, unknown>) { m.providerCtor(options) }
    close() { return m.closeFn() }
  }
  class MaxTurnsExceededError extends Error {}
  class ModelBehaviorError extends Error {}
  class ToolCallError extends Error {}
  return {
    Agent, Runner, OpenAIProvider, MaxTurnsExceededError, ModelBehaviorError, ToolCallError,
    tool: (options: Record<string, unknown>) => { m.toolFn(options); return options }
  }
})
vi.mock('openai', () => {
  class OpenAI {
    constructor(options: Record<string, unknown>) { m.openaiCtor(options) }
  }
  return { default: OpenAI }
})
vi.mock('../src/main/wsa/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/wsa/client')>()
  return { ...actual, searchWsa: m.mockSearchWsa }
})

import {
  MAX_AGENT_SEARCHES,
  MAX_AGENT_TURNS,
  createCompatibleFetch,
  isOfficialOpenAIEndpoint,
  normalizeAgentBaseUrl,
  runYuanbaoAgent
} from '../src/main/wsa/agent'
import { WsaClientError } from '../src/main/wsa/client'
import { WSA_MIN_CONFIDENCE } from '../src/main/wsa/extract'
import { MaxTurnsExceededError, ModelBehaviorError, ToolCallError } from '@openai/agents'
import type { WsaHit } from '../src/main/wsa/client'

const llm = {
  enabled: false,
  apiBaseUrl: 'https://llm.example.com/v1',
  apiKey: 'secret-key',
  model: 'hy4-flash'
}
const hit = (overrides: Partial<WsaHit> = {}): WsaHit => ({
  title: 'Album page',
  url: 'https://shop.example.com/item/1',
  passage: 'a passage',
  content: 'long content',
  site: 'Shop',
  date: '2025/01/01',
  score: 0.9,
  coverUrl: 'https://shop.example.com/cover.jpg',
  ...overrides
})
const item = (extra: Record<string, unknown> = {}) => ({
  name: 'Album',
  artist: 'Artist',
  details: { label: 'Label', format: 'CD, Album', country: 'Japan', released: '2025-01-01', genre: 'Jazz' },
  priceMin: 1000,
  priceMax: 3000,
  currency: 'JPY',
  link: 'https://shop.example.com/item/1',
  coverUrl: 'https://shop.example.com/cover.jpg',
  evidenceIndex: 0,
  confidence: 0.9,
  ...extra
})
const answer = (extra: Record<string, unknown> = {}) => ({
  found: true,
  items: [item()],
  ...extra
})

const agentOptions = () => m.agentCtor.mock.calls[0][0] as Record<string, unknown>
const searchTool = () => agentOptions().tools as Array<Record<string, unknown>> as Array<{
  name: string
  parameters: Record<string, unknown>
  strict: boolean
  errorFunction: (ctx: { context: { lastError?: WsaClientError } }, err: unknown) => string
  execute: (input: unknown, ctx?: { context: unknown }, details?: { signal?: AbortSignal }) => Promise<string>
}>[]
const runOptions = () => m.runFn.mock.calls[0][2] as { context: { hits: WsaHit[]; searchCount: number; site?: string; siteFailure?: WsaClientError; allowRefinements: boolean; lastError?: WsaClientError }; maxTurns: number; signal: AbortSignal }
const runInput = () => m.runFn.mock.calls[0][1] as string

beforeEach(() => {
  vi.clearAllMocks()
  m.fetchMock = vi.fn()
  vi.stubGlobal('fetch', m.fetchMock)
  m.runFn.mockResolvedValue({ finalOutput: answer(), state: { usage: { requests: 2 } } })
  m.closeFn.mockResolvedValue(undefined)
  m.mockSearchWsa.mockResolvedValue([])
})

afterEach(() => vi.unstubAllGlobals())

describe('runYuanbaoAgent configuration', () => {
  it('builds an isolated chat-completions provider and one structured-output agent', async () => {
    const result = await runYuanbaoAgent('UCCG-90530', 'UCCG-90530', [hit()], llm, 'sk-test')

    expect(m.openaiCtor).toHaveBeenCalledWith({
      apiKey: 'secret-key',
      baseURL: 'https://llm.example.com/v1',
      timeout: 60000,
      maxRetries: 0,
      fetch: expect.any(Function)
    })
    expect(m.providerCtor).toHaveBeenCalledWith({ openAIClient: expect.anything(), useResponses: false })
    expect(m.runnerCtor).toHaveBeenCalledWith(expect.objectContaining({
      tracingDisabled: true,
      traceIncludeSensitiveData: false,
      modelSettings: {
        temperature: 0,
        timeoutMs: 60000,
        toolChoice: 'auto',
        parallelToolCalls: false
      }
    }))
    const agent = agentOptions()
    expect(agent.model).toBe('hy4-flash')
    expect(agent.tools).toHaveLength(1)
    expect(searchTool()[0].name).toBe('search_web')
    expect(searchTool()[0].strict).toBe(false)
    expect(agent.outputType).toMatchObject({ type: 'json_schema', name: 'yuanbao_cd_release', strict: false })
    const schema = (agent.outputType as { schema: Record<string, any> }).schema
    expect(schema.type).toBe('object')
    expect(schema.required).toEqual(['found', 'items'])
    expect(schema.properties.items.type).toBe('array')
    expect(schema.properties.items.items.properties.confidence).toMatchObject({ minimum: 0, maximum: 1 })
    expect(agent.instructions).toContain('primary disambiguation key')
    expect(agent.instructions).toContain('BOTH the SearchPro search query')
    expect(agent.instructions).not.toContain('only a hint from an earlier search')
    expect(agent.instructions).toContain('Never invent')
    expect(agent.instructions).toContain('confidence')
    expect(agent.instructions).toContain(String(WSA_MIN_CONFIDENCE))
    expect(agent.instructions).toContain('At most 2 additional searches')
    expect(runInput()).toContain('UCCG-90530')
    expect(runInput()).toContain('Search query (catalog number): UCCG-90530')
    expect(runInput()).not.toContain('Starting keyword')
    expect(runInput()).toContain('[0] title: Album page')
    expect(runInput()).toContain('"confidence" descending')
    expect(runOptions()).toMatchObject({ maxTurns: MAX_AGENT_TURNS, context: { searchCount: 1 } })
    expect(runOptions().signal).toBeInstanceOf(AbortSignal)
    expect(result.extraction?.found).toBe(true)
    expect(result.extraction?.items).toHaveLength(1)
    expect(result.hits).toEqual([hit()])
    expect(m.closeFn).toHaveBeenCalledTimes(1)
  })

  it('does not require llm.enabled and rejects incomplete LLM connection fields', async () => {
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], undefined, 'sk-test'))
      .rejects.toMatchObject({ kind: 'missing_llm' })
    expect(m.runFn).not.toHaveBeenCalled()
    expect(m.openaiCtor).not.toHaveBeenCalled()
  })

  it('omits non-standard reasoning options for the official OpenAI endpoint', async () => {
    await runYuanbaoAgent('UCCG-90530', 'kw', [hit()], { ...llm, apiBaseUrl: 'https://api.openai.com/v1/chat/completions' }, 'sk-test')
    expect(m.openaiCtor).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.openai.com/v1' }))
    expect(m.runnerCtor.mock.calls[0][0].modelSettings.providerData).toBeUndefined()
    expect(m.openaiCtor.mock.calls[0][0].fetch).toBe(fetch)
  })
})

describe('search_web tool', () => {
  it('adds deduplicated hits with stable global indices', async () => {
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test')
    const ctx = runOptions().context
    m.mockSearchWsa.mockResolvedValue([
      hit({ url: 'https://shop.example.com/item/2' }),
      hit() // duplicate of the seed hit
    ])
    const controller = new AbortController()
    const text = await searchTool()[0].execute(
      { query: 'UCCG-90530 CD' }, { context: ctx }, { signal: controller.signal }
    )
    expect(m.mockSearchWsa).toHaveBeenCalledWith('UCCG-90530 CD', 'sk-test', undefined, controller.signal)
    expect(ctx.hits).toHaveLength(2)
    expect(ctx.searchCount).toBe(2)
    expect(text).toContain('[1]')
    expect(text).not.toContain('[2]')
    expect(text).toContain('evidenceIndex')
  })

  it('enforces the paid-search cap and rejects an empty query', async () => {
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test')
    const ctx = runOptions().context
    const tool = searchTool()[0]
    expect(await tool.execute({ query: '  ' }, { context: ctx })).toContain('non-empty string')
    expect(m.mockSearchWsa).not.toHaveBeenCalled()

    await tool.execute({ query: 'first refinement' }, { context: ctx })
    await tool.execute({ query: 'second refinement' }, { context: ctx })
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(MAX_AGENT_SEARCHES - 1)
    expect(await tool.execute({ query: 'third refinement' }, { context: ctx })).toContain('Search budget exhausted')
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(MAX_AGENT_SEARCHES - 1)
    expect(ctx.searchCount).toBe(MAX_AGENT_SEARCHES)
  })

  it('reports when a refinement returns no new evidence and honours cancellation', async () => {
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test')
    const ctx = runOptions().context
    m.mockSearchWsa.mockResolvedValue([hit()])
    const tool = searchTool()[0]
    expect(await tool.execute({ query: 'same hits' }, { context: ctx })).toContain('no new evidence')

    const controller = new AbortController()
    controller.abort()
    await expect(tool.execute({ query: 'cancelled' }, { context: ctx }, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(m.mockSearchWsa).toHaveBeenCalledTimes(1)
  })

  it('deduplicates hits that have no URL', async () => {
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit({ url: null })], llm, 'sk-test')
    const ctx = runOptions().context
    m.mockSearchWsa.mockResolvedValue([hit({ url: null }), hit({ url: 'https://shop.example.com/item/2' })])
    await searchTool()[0].execute({ query: 'refinement' }, { context: ctx })
    expect(ctx.hits).toHaveLength(2)
  })

  it('records classified tool errors for the model and for the host', async () => {
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test')
    const ctx = runOptions().context
    const error = new WsaClientError('元宝搜索鉴权失败：请检查服务 API Key 是否正确、是否已开通服务', 'business', 'UnauthorizedOperation')
    const message = searchTool()[0].errorFunction({ context: ctx }, error)
    expect(message).toContain('鉴权失败')
    expect(ctx.lastError).toBe(error)
  })

  it('carries the same Site restriction into the context, input and every refinement', async () => {
    const site = 'www.hmv.co.jp'
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test', site)
    expect(runOptions().context).toMatchObject({ site })
    expect(runInput()).toContain(`Site restriction (single hostname, applies to every search in this run): ${site}`)
    expect(agentOptions().instructions).toContain('do not add "site:"')
    const ctx = runOptions().context
    const controller = new AbortController()
    await searchTool()[0].execute(
      { query: 'UCCG-90530 CD' }, { context: ctx }, { signal: controller.signal }
    )
    expect(m.mockSearchWsa).toHaveBeenCalledWith('UCCG-90530 CD', 'sk-test', site, controller.signal)
  })

  it('refuses refinements in a single-site probe run', async () => {
    await runYuanbaoAgent(
      'UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test', 'www.hmv.co.jp', undefined,
      { allowRefinements: false }
    )
    expect(runOptions().context.allowRefinements).toBe(false)
    expect(agentOptions().instructions).toContain('search_web is disabled')
    expect(agentOptions().instructions).not.toContain('At most 2 additional searches')
    const ctx = runOptions().context
    const text = await searchTool()[0].execute({ query: 'better query' }, { context: ctx })
    expect(text).toContain('search_web is disabled in this probe run')
    expect(m.mockSearchWsa).not.toHaveBeenCalled()
    expect(ctx.searchCount).toBe(1)
  })

  it('blocks further paid searches after a Site restriction failure', async () => {
    const site = 'www.hmv.co.jp'
    await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit()], llm, 'sk-test', site)
    const ctx = runOptions().context
    const tool = searchTool()[0]
    const error = new WsaClientError('元宝搜索参数不合法：单域名 Site 仍报错', 'business', 'InvalidParameter')
    tool.errorFunction({ context: ctx }, error)
    expect(ctx.siteFailure).toBe(error)
    const text = await tool.execute({ query: 'another refinement' }, { context: ctx })
    expect(text).toContain('search_web is disabled after a Site restriction failure')
    expect(m.mockSearchWsa).not.toHaveBeenCalled()
  })

  it('surfaces a site failure when the agent concludes found=false', async () => {
    const error = new WsaClientError('元宝搜索参数不合法：单域名 Site 仍报错', 'business', 'InvalidParameter')
    m.runFn.mockImplementationOnce((_agent, _input, options: { context: { siteFailure?: WsaClientError } }) => {
      options.context.siteFailure = error
      return Promise.resolve({ finalOutput: answer({ found: false }), state: {} })
    })
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test', 'tower.jp'))
      .rejects.toMatchObject({ kind: 'business', code: 'InvalidParameter' })
  })

  it('prefers a site failure when the agent only offers low-confidence items', async () => {
    const error = new WsaClientError('元宝搜索参数不合法：单域名 Site 仍报错', 'business', 'InvalidParameter')
    m.runFn.mockImplementationOnce((_agent, _input, options: { context: { siteFailure?: WsaClientError } }) => {
      options.context.siteFailure = error
      return Promise.resolve({ finalOutput: answer({ items: [item({ confidence: 0.5 })] }), state: {} })
    })
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test', 'tower.jp'))
      .rejects.toMatchObject({ kind: 'business', code: 'InvalidParameter' })
  })
})

describe('runYuanbaoAgent outcomes and errors', () => {
  it('returns an empty extraction for found=false answers', async () => {
    m.runFn.mockResolvedValue({ finalOutput: answer({ found: false }), state: { usage: { requests: 1 } } })
    const result = await runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test')
    expect(result.extraction).toEqual({ found: false, items: [] })
  })

  it('treats a non-object finalOutput or a malformed items array as an llm error', async () => {
    m.runFn.mockResolvedValue({ finalOutput: undefined, state: {} })
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test'))
      .rejects.toMatchObject({ kind: 'llm' })

    m.runFn.mockResolvedValue({ finalOutput: { found: true, items: {} }, state: {} })
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test'))
      .rejects.toMatchObject({ kind: 'llm' })
  })

  it('prefers a classified service error when no release was concluded', async () => {
    const error = new WsaClientError('元宝搜索触发频率限制或额度耗尽，请稍后重试', 'business', 'RequestLimitExceeded')
    for (const initialHits of [[], [hit()]]) {
      m.runFn.mockImplementationOnce((_agent, _input, options: { context: { lastError?: WsaClientError } }) => {
        options.context.lastError = error
        return Promise.resolve({ finalOutput: answer({ found: false }), state: {} })
      })
      await expect(runYuanbaoAgent('UCCG-90530', 'kw', initialHits, llm, 'sk-test'))
        .rejects.toMatchObject({ kind: 'business', code: 'RequestLimitExceeded' })
    }
  })

  it('keeps a successful conclusion even if one refinement failed', async () => {
    m.runFn.mockImplementationOnce((_agent, _input, options: { context: { lastError?: WsaClientError } }) => {
      options.context.lastError = new WsaClientError('元宝搜索请求失败：socket hang up', 'network')
      return Promise.resolve({ finalOutput: answer(), state: {} })
    })
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test'))
      .resolves.toMatchObject({ extraction: { found: true } })
  })

  it('maps agent-loop, tool and timeout errors to classified WsaClientErrors', async () => {
    const cases: Array<[unknown, string]> = [
      [new MaxTurnsExceededError('too many'), 'agent'],
      [new ModelBehaviorError('bad output'), 'agent'],
      [new ToolCallError('tool blew up'), 'agent'],
      [Object.assign(new Error('deadline'), { name: 'TimeoutError' }), 'network'],
      [new Error('socket closed'), 'agent']
    ]
    for (const [error, kind] of cases) {
      m.runFn.mockRejectedValueOnce(error)
      await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test'))
        .rejects.toMatchObject({ name: 'WsaClientError', kind })
    }
    expect(m.closeFn).toHaveBeenCalledTimes(cases.length)
  })

  it('preserves cancellation before and during the run', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test', undefined, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(m.openaiCtor).not.toHaveBeenCalled()

    const second = new AbortController()
    m.runFn.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    const promise = runYuanbaoAgent('UCCG-90530', 'kw', [hit()], llm, 'sk-test', undefined, second.signal)
    // Let runFn be invoked before aborting the caller signal.
    await vi.waitFor(() => expect(m.runFn).toHaveBeenCalled())
    second.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('provider compatibility helpers', () => {
  it('normalizes the three supported apiBaseUrl shapes', () => {
    expect(normalizeAgentBaseUrl(' https://llm.example.com/v1/ ')).toBe('https://llm.example.com/v1')
    expect(normalizeAgentBaseUrl('https://llm.example.com/v1/chat/completions')).toBe('https://llm.example.com/v1')
    expect(normalizeAgentBaseUrl('https://llm.example.com/chat/completions/')).toBe('https://llm.example.com')
    expect(isOfficialOpenAIEndpoint('https://api.openai.com/v1')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://llm.example.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('not a url')).toBe(false)
  })

  it('rewrites json_schema to json_object for compatible endpoints while keeping the signal', async () => {
    const compatible = createCompatibleFetch('https://llm.example.com/v1')
    const controller = new AbortController()
    await compatible('https://llm.example.com/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({ model: 'hy4-flash', response_format: { type: 'json_schema', json_schema: { strict: false } } })
    })
    const body = JSON.parse(m.fetchMock.mock.calls[0][1].body)
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(body.reasoning_effort).toBe('no_think')
    expect(body.model).toBe('hy4-flash')
    expect(m.fetchMock.mock.calls[0][1].signal).toBe(controller.signal)

    await compatible('https://llm.example.com/v1/chat/completions', { body: 'not json' })
    expect(m.fetchMock.mock.calls[1][1].body).toBe('not json')
  })

  it('leaves official OpenAI endpoints untouched', () => {
    expect(createCompatibleFetch('https://api.openai.com/v1')).toBe(fetch)
  })
})

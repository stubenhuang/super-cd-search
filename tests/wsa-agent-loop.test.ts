import { createServer, type Server } from 'node:http'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockSearchWsa } = vi.hoisted(() => ({ mockSearchWsa: vi.fn() }))
vi.mock('../src/main/wsa/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/wsa/client')>()
  return { ...actual, searchWsa: mockSearchWsa }
})

import { runYuanbaoAgent, MAX_AGENT_SEARCHES } from '../src/main/wsa/agent'
import type { WsaHit } from '../src/main/wsa/client'

const hit = (url: string): WsaHit => ({
  title: 'Album page',
  url,
  passage: 'a passage',
  content: 'long content',
  site: 'Shop',
  date: '2025/01/01',
  score: 0.9,
  coverUrl: null
})

interface ScriptedResponse {
  toolCall?: string
  content?: string
}

let server: Server
let baseURL: string
let bodies: Array<Record<string, unknown>>

/** A local OpenAI-compatible endpoint so the real SDK loop runs without network calls. */
function startServer(script: ScriptedResponse[]): Promise<void> {
  bodies = []
  return new Promise(resolve => {
    server = createServer((request, response) => {
      let raw = ''
      request.on('data', chunk => { raw += chunk })
      request.on('end', () => {
        const body = JSON.parse(raw)
        bodies.push(body)
        const step = script[Math.min(bodies.length - 1, script.length - 1)]
        const message = step.toolCall
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: `call_${bodies.length}`,
                type: 'function',
                function: { name: 'search_web', arguments: JSON.stringify({ query: step.toolCall }) }
              }]
            }
          : { role: 'assistant', content: step.content ?? '' }
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({
          id: `chatcmpl-${bodies.length}`,
          object: 'chat.completion',
          created: 1,
          model: 'fake',
          choices: [{ index: 0, message, finish_reason: step.toolCall ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
      resolve()
    })
  })
}

const llm = { enabled: false, apiBaseUrl: '', apiKey: 'secret-key', model: 'fake' }

beforeEach(() => {
  vi.clearAllMocks()
  mockSearchWsa.mockImplementation(async (query: string) => [hit(`https://shop.example.com/${query}`)])
})

afterEach(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()))
})

describe('runYuanbaoAgent with the real SDK loop', () => {
  it('refines the query, caps paid searches and returns multiple high-confidence items', async () => {
    const finalItem = (extra: Record<string, unknown> = {}) => ({
      name: 'Album',
      artist: 'Artist',
      details: { label: null, format: null, country: null, released: null, genre: null },
      priceMin: null,
      priceMax: null,
      currency: null,
      link: 'https://shop.example.com/second',
      coverUrl: null,
      evidenceIndex: 2,
      confidence: 0.92,
      ...extra
    })
    const final = {
      found: true,
      items: [
        finalItem(),
        finalItem({ confidence: 0.8, evidenceIndex: 0, link: 'https://shop.example.com/seed' })
      ]
    }
    await startServer([
      { toolCall: 'first' },
      { toolCall: 'second' },
      { toolCall: 'third' },
      { content: JSON.stringify(final) }
    ])
    const result = await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit('https://shop.example.com/seed')], { ...llm, apiBaseUrl: baseURL }, 'sk-test', 'www.hmv.co.jp')

    expect(mockSearchWsa).toHaveBeenCalledTimes(MAX_AGENT_SEARCHES - 1)
    for (const call of mockSearchWsa.mock.calls) expect(call[2]).toBe('www.hmv.co.jp')
    expect(result.hits.map(h => h.url)).toEqual([
      'https://shop.example.com/seed',
      'https://shop.example.com/first',
      'https://shop.example.com/second'
    ])
    expect(result.extraction?.items).toHaveLength(2)
    expect(result.extraction?.items.map(entry => [entry.confidence, entry.link])).toEqual([
      [0.92, 'https://shop.example.com/second'],
      [0.8, 'https://shop.example.com/seed']
    ])
    expect(bodies.length).toBeLessThanOrEqual(6)
    for (const body of bodies) {
      expect(body.response_format).toEqual({ type: 'json_object' })
      expect(body.reasoning_effort).toBe('no_think')
      expect(body.temperature).toBe(0)
      expect(body.tools).toHaveLength(1)
    }
    const budgetText = bodies[3].messages.filter((msg: { role?: string }) => msg.role === 'tool').at(-1) as { content?: string } | undefined
    expect(budgetText?.content).toContain('Search budget exhausted')
  })

  it('stops with a found=false conclusion when the model declines to search', async () => {
    const final = { found: false, items: [] }
    await startServer([{ content: JSON.stringify(final) }])
    const result = await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit('https://shop.example.com/seed')], { ...llm, apiBaseUrl: baseURL }, 'sk-test')
    expect(result.extraction?.found).toBe(false)
    expect(mockSearchWsa).not.toHaveBeenCalled()
  })

  it('discards a low-confidence item in the real SDK loop', async () => {
    const final = {
      found: true,
      items: [{
        name: 'Album', artist: 'Artist',
        details: { label: null, format: null, country: null, released: null, genre: null },
        priceMin: null, priceMax: null, currency: null,
        link: 'https://shop.example.com/seed', coverUrl: null,
        evidenceIndex: 0, confidence: 0.5
      }]
    }
    await startServer([{ content: JSON.stringify(final) }])
    const result = await runYuanbaoAgent('UCCG-90530', 'Artist Album', [hit('https://shop.example.com/seed')], { ...llm, apiBaseUrl: baseURL }, 'sk-test')
    expect(result.extraction).toEqual({ found: false, items: [] })
  })

  it('refuses search_web in a real SDK probe run', async () => {
    const final = {
      found: true,
      items: [{
        name: 'Album', artist: 'Artist',
        details: { label: null, format: null, country: null, released: null, genre: null },
        priceMin: null, priceMax: null, currency: null,
        link: 'https://shop.example.com/seed', coverUrl: null,
        evidenceIndex: 0, confidence: 0.9
      }]
    }
    await startServer([{ toolCall: 'refine' }, { content: JSON.stringify(final) }])
    const result = await runYuanbaoAgent(
      'UCCG-90530', 'Artist Album', [hit('https://shop.example.com/seed')],
      { ...llm, apiBaseUrl: baseURL }, 'sk-test', 'www.hmv.co.jp', undefined,
      { allowRefinements: false }
    )
    expect(result.extraction.items).toHaveLength(1)
    expect(mockSearchWsa).not.toHaveBeenCalled()
    const toolText = bodies[1].messages.filter((msg: { role?: string }) => msg.role === 'tool').at(-1) as { content?: string } | undefined
    expect(toolText?.content).toContain('search_web is disabled in this probe run')
  })
})

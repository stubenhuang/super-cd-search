import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { LLMClient } from '../src/main/llm/client'
import { SMART_SEARCH_LLM_ENDPOINT, SMART_SEARCH_LLM_MODEL } from '../src/shared/smart-search'

const baseSettings = {
  apiKey: 'secret-key',
  sites: ['kojima', 'cdjapan']
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('LLMClient', () => {
  it('sends chat completions request and maps the response', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"name":"Album"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        }),
        { status: 200 }
      )
    )

    const client = new LLMClient(baseSettings)
    const result = await client.chat([{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 100 })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toBe(SMART_SEARCH_LLM_ENDPOINT)
    expect(options.method).toBe('POST')
    expect(options.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret-key'
    })
    const body = JSON.parse(options.body)
    expect(body).toMatchObject({
      model: SMART_SEARCH_LLM_MODEL,
      temperature: 0.7,
      max_tokens: 100,
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: 'hi' }]
    })
    expect(result.content).toBe('{"name":"Album"}')
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })
  })

  it('uses fixed temperature/json mode and a default max_tokens cap', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    )
    const client = new LLMClient(baseSettings)
    await client.chat([{ role: 'system', content: 'be nice' }])
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.temperature).toBe(0)
    expect(body.max_tokens).toBe(1024)
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.response_format).toEqual({ type: 'json_object' })
  })

  it('ignores legacy endpoint/model fields left in stored settings', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    )
    const client = new LLMClient({
      ...baseSettings,
      apiBaseUrl: 'https://api.deepseek.com/chat/completions/',
      model: 'gpt-4o-mini'
    } as never)
    await client.chat([{ role: 'user', content: 'x' }])
    expect(fetchMock.mock.calls[0][0]).toBe(SMART_SEARCH_LLM_ENDPOINT)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe(SMART_SEARCH_LLM_MODEL)
  })

  it('falls back to reasoning_content when DeepSeek leaves content empty', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '', reasoning_content: '{"details":{"label":"L"}}' } }]
        }),
        { status: 200 }
      )
    )
    const client = new LLMClient(baseSettings)
    const result = await client.chat([{ role: 'user', content: 'x' }])
    expect(result.content).toBe('{"details":{"label":"L"}}')
  })

  it('retries without max_tokens once when reasoning exhausts the token budget', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 })
      )

    const client = new LLMClient(baseSettings)
    const result = await client.chat([{ role: 'user', content: 'x' }], { maxTokens: 100 })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).max_tokens).toBe(100)
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBeUndefined()
    expect(result.content).toBe('{"ok":true}')
  })

  it('drops the default cap once when no maxTokens option was given', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 })
      )

    const client = new LLMClient(baseSettings)
    const result = await client.chat([{ role: 'user', content: 'x' }])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).max_tokens).toBe(1024)
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBeUndefined()
    expect(result.content).toBe('{"ok":true}')
  })

  it('reports usage as undefined when the API omits it', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    )
    const client = new LLMClient(baseSettings)
    const result = await client.chat([{ role: 'user', content: 'x' }])
    expect(result.usage).toBeUndefined()
  })

  it('throws with status text on non-ok responses', async () => {
    fetchMock.mockResolvedValue(new Response('rate limited', { status: 429 }))
    const client = new LLMClient(baseSettings)
    await expect(client.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'LLM API error 429: rate limited'
    )
  })

  it('throws on empty response content', async () => {
    // A fresh Response per retry: a consumed body cannot be read twice.
    fetchMock.mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), { status: 200 })
    ))
    const client = new LLMClient(baseSettings)
    await expect(client.chat([{ role: 'user', content: 'x' }])).rejects.toThrow('Empty response from LLM')
  })

  it('rethrows non-abort fetch errors', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'))
    const client = new LLMClient(baseSettings)
    await expect(client.chat([{ role: 'user', content: 'x' }])).rejects.toThrow('connection refused')
  })

  it('maps an AbortError to a timeout message', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(
      (_url: string, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const err = new Error('Aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
    )

    const client = new LLMClient(baseSettings)
    const promise = client.chat([{ role: 'user', content: 'x' }])
    const assertion = expect(promise).rejects.toThrow('LLM API request timed out')
    await vi.advanceTimersByTimeAsync(60000)
    await assertion
  })
})

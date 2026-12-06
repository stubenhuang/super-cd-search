import type { SmartSearchSettings } from '../../shared/types'
import { SMART_SEARCH_LLM_ENDPOINT, SMART_SEARCH_LLM_MODEL } from '../../shared/smart-search'
import type { ChatMessage, ChatOptions, LLMResponse } from './types'
import { createAbortError, throwIfAborted } from '../browser/abort'
import { logger } from '../logger'

const DEFAULT_TIMEOUT = 60000
/** Deterministic JSON extraction; no longer user-configurable. */
const DEFAULT_TEMPERATURE = 0
/** Both prompts ask for a short JSON object; cap runaway output. */
const DEFAULT_MAX_TOKENS = 1024

class EmptyLLMResponseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EmptyLLMResponseError'
  }
}

interface LLMApiResponse {
  choices?: Array<{
    message?: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
    }
    finish_reason?: string | null
  }>
  error?: { message?: string }
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

export class LLMClient {
  private settings: SmartSearchSettings

  constructor(settings: SmartSearchSettings) {
    this.settings = settings
  }

  async chat(messages: ChatMessage[], options?: ChatOptions): Promise<LLMResponse> {
    const effective: ChatOptions = {
      ...options,
      maxTokens: options?.maxTokens ?? DEFAULT_MAX_TOKENS
    }
    try {
      return await this.request(messages, effective)
    } catch (err) {
      // A truncated or empty JSON answer may be caused by the cap (or by a
      // reasoning model spending its budget on thinking). Retry once without
      // the cap so the model has room for its final JSON answer.
      if (err instanceof EmptyLLMResponseError && effective.maxTokens !== undefined) {
        logger.warn('llm.client', 'empty response with max_tokens cap, retrying without cap', {
          model: SMART_SEARCH_LLM_MODEL,
          previousMaxTokens: effective.maxTokens
        })
        return await this.request(messages, { ...effective, maxTokens: undefined })
      }
      throw err
    }
  }

  private async request(messages: ChatMessage[], options?: ChatOptions): Promise<LLMResponse> {
    const url = SMART_SEARCH_LLM_ENDPOINT
    const startedAt = Date.now()
    logger.debug('llm.client', 'chat request start', {
      model: SMART_SEARCH_LLM_MODEL,
      url,
      messageCount: messages.length,
      promptCharacters: messages.reduce((total, m) => total + m.content.length, 0),
      maxTokens: options?.maxTokens
    })

    const body: Record<string, unknown> = {
      model: SMART_SEARCH_LLM_MODEL,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
      temperature: options?.temperature ?? DEFAULT_TEMPERATURE,
      // hy4-flash defaults to deep thinking; reasoning tokens count against
      // completion_tokens and add seconds to these short extraction answers.
      thinking: { type: 'disabled' },
      // Both prompts explicitly ask for one JSON object; avoid prose/fences.
      response_format: { type: 'json_object' }
    }
    if (options?.maxTokens !== undefined) {
      body.max_tokens = options.maxTokens
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), options?.timeoutMs ?? DEFAULT_TIMEOUT)

    // The internal timeout and a caller's cancellation share one signal, so an
    // abort can come from either side. They are told apart in the catch below.
    const externalSignal = options?.signal
    const onExternalAbort = () => controller.abort()
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      throwIfAborted(externalSignal)
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.settings.apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      })

      logger.debug('llm.client', 'chat request response', {
        model: SMART_SEARCH_LLM_MODEL,
        status: response.status,
        durationMs: Date.now() - startedAt
      })

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error')
        logger.warn('llm.client', 'chat request failed', { model: SMART_SEARCH_LLM_MODEL, status: response.status, errorText: errorText.slice(0, 500) })
        throw new Error(`LLM API error ${response.status}: ${errorText}`)
      }

      let data: LLMApiResponse
      try {
        data = await response.json() as LLMApiResponse
      } catch {
        throw new EmptyLLMResponseError('LLM returned an invalid JSON response')
      }

      if (!data.choices || data.choices.length === 0) {
        throw new EmptyLLMResponseError(data.error?.message || 'Empty response from LLM')
      }

      const choice = data.choices[0]
      let content = typeof choice?.message?.content === 'string'
        ? choice.message.content.trim()
        : ''

      // OpenAI-compatible fallback for providers that put the final answer in
      // `reasoning_content` while leaving `content` empty.
      if (!content && typeof choice?.message?.reasoning_content === 'string') {
        logger.debug('llm.client', 'content empty, falling back to reasoning_content', { model: SMART_SEARCH_LLM_MODEL })
        content = choice.message.reasoning_content.trim()
      }

      if (!content) {
        throw new EmptyLLMResponseError(
          `Empty response from LLM (finish_reason: ${choice?.finish_reason ?? 'unknown'})`
        )
      }

      logger.debug('llm.client', 'chat request complete', {
        model: SMART_SEARCH_LLM_MODEL,
        contentCharacters: content.length,
        durationMs: Date.now() - startedAt
      })

      return {
        content,
        usage: data.usage ? {
          promptTokens: data.usage.prompt_tokens,
          completionTokens: data.usage.completion_tokens,
          totalTokens: data.usage.total_tokens
        } : undefined
      }
    } catch (err) {
      if (externalSignal?.aborted) {
        logger.debug('llm.client', 'chat request cancelled by caller', {
          model: SMART_SEARCH_LLM_MODEL,
          durationMs: Date.now() - startedAt
        })
        throw createAbortError()
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('LLM API request timed out')
      }
      throw err
    } finally {
      clearTimeout(timeoutId)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

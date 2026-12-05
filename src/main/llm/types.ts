export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatOptions {
  temperature?: number
  maxTokens?: number
  /**
   * Caller-owned cancellation signal. Distinct from the client's internal
   * 60s timeout: when this aborts, the failure is reported as a cancellation
   * rather than a timeout.
   */
  signal?: AbortSignal
  /** Request a JSON-only response from providers that support `response_format`. */
  responseFormat?: 'json_object'
  /** Disable deep reasoning for providers that understand `reasoning_effort`. */
  reasoningEffort?: 'no_think'
}

export interface LLMResponse {
  content: string
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
}

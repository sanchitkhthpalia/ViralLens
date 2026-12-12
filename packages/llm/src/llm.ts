import type { ServerConfig } from '@docchat/shared';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** A JSON Schema object, as the provider's structured output expects it. */
export type JsonSchema = Record<string, unknown>;

export interface JsonRequest {
  messages: ChatMessage[];
  /** Name of the schema, for the provider. Letters, digits, _ and - only. */
  schemaName: string;
  schema: JsonSchema;
  maxOutputTokens: number;
  signal?: AbortSignal | undefined;
}

export interface JsonResponse {
  /** Parsed JSON. The caller validates it. */
  json: unknown;
  usage: { promptTokens: number; completionTokens: number } | null;
}

/** The only way the app talks to a language model. */
export interface LLM {
  readonly provider: string;
  readonly model: string;
  /** False when a required setting (an API key) is missing. */
  readonly configured: boolean;
  completeJson(request: JsonRequest): Promise<JsonResponse>;
}

/** Rate limited, and still rate limited after the retries. */
export class LlmBusyError extends Error {
  override name = 'LlmBusyError';
}
/** The provider failed or was unreachable after the retries. */
export class LlmUnavailableError extends Error {
  override name = 'LlmUnavailableError';
}
/** The provider answered, but not with JSON. */
export class LlmBadOutputError extends Error {
  override name = 'LlmBadOutputError';
}
export class LlmNotConfiguredError extends Error {
  override name = 'LlmNotConfiguredError';
}

export interface RetryOptions {
  attempts: number;
  /** First backoff; doubles each retry, with jitter. */
  baseDelayMs: number;
  /** A retry-after longer than this fails at once instead of waiting. */
  maxWaitMs: number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });

export const DEFAULT_RETRY: RetryOptions = {
  attempts: 3,
  baseDelayMs: 1000,
  maxWaitMs: 20_000,
  sleep,
};

/** Statuses worth retrying: rate limit, flex capacity, server errors. */
const RETRYABLE = new Set([429, 498, 500, 502, 503, 504]);

/**
 * POSTs JSON with retries and exponential backoff. Honors retry-after on
 * 429. Never puts the request or response body in an error message: they
 * hold document text.
 */
export async function postJsonWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: { headers: Record<string, string>; body: unknown; timeoutMs: number },
  signal: AbortSignal | undefined,
  retry: RetryOptions,
): Promise<unknown> {
  let lastStatus: number | null = null;
  for (let attempt = 1; attempt <= retry.attempts; attempt++) {
    const timeout = AbortSignal.timeout(init.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...init.headers },
        body: JSON.stringify(init.body),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // Network error or our timeout: retry.
      lastStatus = null;
      if (attempt < retry.attempts) {
        await retry.sleep(backoff(retry, attempt), signal);
        continue;
      }
      throw new LlmUnavailableError('LLM request failed: network or timeout');
    }
    if (response.ok) {
      try {
        return await response.json();
      } catch {
        throw new LlmBadOutputError('LLM response was not JSON');
      }
    }
    lastStatus = response.status;
    if (response.status === 400) {
      // With a strict JSON schema, Groq answers 400 json_validate_failed when
      // the model's output didn't match it. That is a bad generation, not a
      // bad request: try again. Only the error code is read; the body also
      // holds the failed output, which never goes into an error or a log.
      if ((await errorCode(response)) === 'json_validate_failed') {
        if (attempt < retry.attempts) continue;
        throw new LlmBadOutputError('LLM output failed schema validation');
      }
      break;
    }
    // Drain the body without reading it into an error.
    await response.body?.cancel().catch(() => undefined);
    if (!RETRYABLE.has(response.status) || attempt === retry.attempts) break;
    let wait = backoff(retry, attempt);
    const retryAfter = Number(response.headers.get('retry-after'));
    if (response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
      wait = retryAfter * 1000;
      if (wait > retry.maxWaitMs) break;
    }
    await retry.sleep(wait, signal);
  }
  if (lastStatus === 429 || lastStatus === 498) {
    throw new LlmBusyError(`LLM rate limited (status ${lastStatus})`);
  }
  throw new LlmUnavailableError(`LLM request failed (status ${lastStatus ?? 'none'})`);
}

/** The provider's error code from an error response, or null. Nothing else is kept. */
async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown } } | null;
    return typeof body?.error?.code === 'string' ? body.error.code : null;
  } catch {
    return null;
  }
}

function backoff(retry: RetryOptions, attempt: number): number {
  const base = retry.baseDelayMs * 2 ** (attempt - 1);
  return base + Math.floor(Math.random() * base * 0.25);
}

function parseContent(content: unknown): unknown {
  if (typeof content !== 'string') {
    throw new LlmBadOutputError('LLM response had no message content');
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new LlmBadOutputError('LLM message content was not JSON');
  }
}

interface ProviderOptions {
  fetch?: typeof fetch;
  retry?: RetryOptions;
}

/**
 * Groq through its OpenAI-compatible API, with strict structured output:
 * the reply always parses against the schema. include_reasoning is off,
 * so gpt-oss's reasoning text is never returned to us.
 */
export function groqLlm(
  config: Pick<
    ServerConfig,
    'GROQ_API_KEY' | 'LLM_MODEL' | 'LLM_REASONING_EFFORT' | 'LLM_TIMEOUT_SECONDS'
  >,
  options: ProviderOptions = {},
): LLM {
  const fetchImpl = options.fetch ?? fetch;
  const retry = options.retry ?? DEFAULT_RETRY;
  const apiKey = config.GROQ_API_KEY;
  const reasoning = config.LLM_MODEL.startsWith('openai/gpt-oss');
  return {
    provider: 'groq',
    model: config.LLM_MODEL,
    configured: apiKey !== undefined,
    async completeJson(request) {
      if (!apiKey) throw new LlmNotConfiguredError('GROQ_API_KEY is not set');
      const body = await postJsonWithRetry(
        fetchImpl,
        'https://api.groq.com/openai/v1/chat/completions',
        {
          headers: { authorization: `Bearer ${apiKey}` },
          timeoutMs: config.LLM_TIMEOUT_SECONDS * 1000,
          body: {
            model: config.LLM_MODEL,
            messages: request.messages,
            response_format: {
              type: 'json_schema',
              json_schema: { name: request.schemaName, strict: true, schema: request.schema },
            },
            max_completion_tokens: request.maxOutputTokens,
            temperature: 0.2,
            ...(reasoning
              ? { reasoning_effort: config.LLM_REASONING_EFFORT, include_reasoning: false }
              : {}),
          },
        },
        request.signal,
        retry,
      );
      const parsed = body as {
        choices?: { message?: { content?: unknown } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        json: parseContent(parsed.choices?.[0]?.message?.content),
        usage: parsed.usage
          ? {
              promptTokens: parsed.usage.prompt_tokens ?? 0,
              completionTokens: parsed.usage.completion_tokens ?? 0,
            }
          : null,
      };
    },
  };
}

/** A local Ollama server, for fully offline development. Nothing leaves the machine. */
export function ollamaLlm(
  config: Pick<ServerConfig, 'OLLAMA_URL' | 'LLM_MODEL' | 'LLM_TIMEOUT_SECONDS'>,
  options: ProviderOptions = {},
): LLM {
  const fetchImpl = options.fetch ?? fetch;
  const retry = options.retry ?? DEFAULT_RETRY;
  return {
    provider: 'ollama',
    model: config.LLM_MODEL,
    configured: true,
    async completeJson(request) {
      const body = await postJsonWithRetry(
        fetchImpl,
        new URL('/api/chat', config.OLLAMA_URL).toString(),
        {
          headers: {},
          // A local model on a CPU is slow.
          timeoutMs: config.LLM_TIMEOUT_SECONDS * 4000,
          body: {
            model: config.LLM_MODEL,
            messages: request.messages,
            stream: false,
            format: request.schema,
            options: { temperature: 0.2, num_predict: request.maxOutputTokens },
          },
        },
        request.signal,
        retry,
      );
      const parsed = body as {
        message?: { content?: unknown };
        prompt_eval_count?: number;
        eval_count?: number;
      };
      return {
        json: parseContent(parsed.message?.content),
        usage: {
          promptTokens: parsed.prompt_eval_count ?? 0,
          completionTokens: parsed.eval_count ?? 0,
        },
      };
    },
  };
}

export function createLlm(config: ServerConfig, options: ProviderOptions = {}): LLM {
  return config.LLM_PROVIDER === 'ollama' ? ollamaLlm(config, options) : groqLlm(config, options);
}

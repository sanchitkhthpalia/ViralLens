import { describe, expect, it } from 'vitest';
import {
  groqLlm,
  LlmBadOutputError,
  LlmBusyError,
  LlmNotConfiguredError,
  LlmUnavailableError,
  ollamaLlm,
  type RetryOptions,
} from './llm';

interface Recorded {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/** A fetch that replays responses in order and records each request. */
function fakeFetch(responses: (() => Response)[]) {
  const requests: Recorded[] = [];
  // postJsonWithRetry always passes a string URL and a JSON string body.
  const impl: typeof fetch = (input, init) => {
    requests.push({
      url: typeof input === 'string' ? input : 'unexpected',
      body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as Record<
        string,
        unknown
      >,
      headers: init?.headers as Record<string, string>,
    });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return Promise.resolve(next());
  };
  return { impl, requests };
}

const waits: number[] = [];
const retry: RetryOptions = {
  attempts: 3,
  baseDelayMs: 100,
  maxWaitMs: 5000,
  sleep: (ms) => {
    waits.push(ms);
    return Promise.resolve();
  },
};

const groqConfig = {
  GROQ_API_KEY: 'test-key',
  LLM_MODEL: 'openai/gpt-oss-120b',
  LLM_REASONING_EFFORT: 'low' as const,
  LLM_TIMEOUT_SECONDS: 5,
};
const ok = (content: unknown) => () =>
  Response.json({
    choices: [{ message: { content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
const status =
  (code: number, headers: Record<string, string> = {}) =>
  () =>
    new Response('{"error":{"message":"x"}}', { status: code, headers });
const request = {
  messages: [{ role: 'user' as const, content: 'q' }],
  schemaName: 'answer',
  schema: { type: 'object' },
  maxOutputTokens: 500,
};

describe('groqLlm', () => {
  it('sends strict structured output and no reasoning text', async () => {
    const fetch = fakeFetch([ok({ a: 1 })]);
    const llm = groqLlm(groqConfig, { fetch: fetch.impl, retry });
    const reply = await llm.completeJson(request);
    expect(reply).toEqual({ json: { a: 1 }, usage: { promptTokens: 100, completionTokens: 20 } });
    const sent = fetch.requests[0];
    expect(sent?.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(sent?.headers.authorization).toBe('Bearer test-key');
    expect(sent?.body).toMatchObject({
      model: 'openai/gpt-oss-120b',
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'answer', strict: true, schema: { type: 'object' } },
      },
      max_completion_tokens: 500,
      reasoning_effort: 'low',
      include_reasoning: false,
    });
  });

  it('retries a rate limit after retry-after, and server errors with backoff', async () => {
    waits.length = 0;
    const fetch = fakeFetch([status(429, { 'retry-after': '2' }), status(503), ok({ a: 2 })]);
    const reply = await groqLlm(groqConfig, { fetch: fetch.impl, retry }).completeJson(request);
    expect(reply.json).toEqual({ a: 2 });
    expect(waits[0]).toBe(2000);
    expect(waits[1]).toBeGreaterThanOrEqual(200);
    expect(waits[1]).toBeLessThan(250);
  });

  it('gives up as busy when still rate limited, or when retry-after is too long', async () => {
    const fetch = fakeFetch([status(429), status(429), status(429)]);
    await expect(
      groqLlm(groqConfig, { fetch: fetch.impl, retry }).completeJson(request),
    ).rejects.toBeInstanceOf(LlmBusyError);
    expect(fetch.requests).toHaveLength(3);

    const long = fakeFetch([status(429, { 'retry-after': '3600' })]);
    await expect(
      groqLlm(groqConfig, { fetch: long.impl, retry }).completeJson(request),
    ).rejects.toBeInstanceOf(LlmBusyError);
    expect(long.requests).toHaveLength(1);
  });

  it("doesn't retry a request error, and keeps the body out of the error", async () => {
    const fetch = fakeFetch([status(400)]);
    const error = await groqLlm(groqConfig, { fetch: fetch.impl, retry })
      .completeJson({ ...request, messages: [{ role: 'user', content: 'SECRET-DOC-TEXT' }] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmUnavailableError);
    expect(String(error)).not.toContain('SECRET-DOC-TEXT');
    expect(fetch.requests).toHaveLength(1);
  });

  it('retries output that failed the schema, and keeps the failed output out of the error', async () => {
    const invalid = () =>
      new Response(
        JSON.stringify({
          error: { code: 'json_validate_failed', failed_generation: 'SECRET-DOC-TEXT' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    const recovered = fakeFetch([invalid, ok({ a: 3 })]);
    const reply = await groqLlm(groqConfig, { fetch: recovered.impl, retry }).completeJson(request);
    expect(reply.json).toEqual({ a: 3 });

    const stuck = fakeFetch([invalid, invalid, invalid]);
    const error = await groqLlm(groqConfig, { fetch: stuck.impl, retry })
      .completeJson(request)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmBadOutputError);
    expect(String(error)).not.toContain('SECRET-DOC-TEXT');
    expect(stuck.requests).toHaveLength(3);
  });

  it('rejects content that is not JSON', async () => {
    const fetch = fakeFetch([
      () => Response.json({ choices: [{ message: { content: 'not json' } }] }),
    ]);
    await expect(
      groqLlm(groqConfig, { fetch: fetch.impl, retry }).completeJson(request),
    ).rejects.toBeInstanceOf(LlmBadOutputError);
  });

  it('is unconfigured without an API key, and makes no request', async () => {
    const fetch = fakeFetch([]);
    const llm = groqLlm({ ...groqConfig, GROQ_API_KEY: undefined }, { fetch: fetch.impl, retry });
    expect(llm.configured).toBe(false);
    await expect(llm.completeJson(request)).rejects.toBeInstanceOf(LlmNotConfiguredError);
    expect(fetch.requests).toHaveLength(0);
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    controller.abort(new Error('client left'));
    const impl = ((_: unknown, init?: RequestInit) =>
      init?.signal?.aborted
        ? Promise.reject(init.signal.reason as Error)
        : Promise.resolve(ok({})())) as typeof fetch;
    await expect(
      groqLlm(groqConfig, { fetch: impl, retry }).completeJson({
        ...request,
        signal: controller.signal,
      }),
    ).rejects.toThrow('client left');
  });
});

describe('ollamaLlm', () => {
  it('sends the schema as format and reads message.content', async () => {
    const fetch = fakeFetch([
      () => Response.json({ message: { content: '{"b":3}' }, prompt_eval_count: 7, eval_count: 3 }),
    ]);
    const llm = ollamaLlm(
      { OLLAMA_URL: 'http://localhost:11434', LLM_MODEL: 'llama3.2', LLM_TIMEOUT_SECONDS: 5 },
      { fetch: fetch.impl, retry },
    );
    const reply = await llm.completeJson(request);
    expect(reply).toEqual({ json: { b: 3 }, usage: { promptTokens: 7, completionTokens: 3 } });
    expect(fetch.requests[0]?.url).toBe('http://localhost:11434/api/chat');
    expect(fetch.requests[0]?.body).toMatchObject({
      model: 'llama3.2',
      stream: false,
      format: { type: 'object' },
    });
  });
});

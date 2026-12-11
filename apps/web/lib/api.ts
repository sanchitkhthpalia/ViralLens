// The only place the browser talks to the backend. Every call goes to /api/*
// on this origin; Next.js proxies it to the api, so the session cookie stays
// first-party. Errors come back as values carrying the server's message,
// which is always safe to show as-is.
import type { AnswerEvent, ErrorResponse } from '@docchat/shared';

export interface ApiError {
  ok: false;
  status: number;
  error: string;
  code?: string;
  resetAt?: string;
}
export type ApiResult<T> = { ok: true; data: T } | ApiError;

const OFFLINE: ApiError = {
  ok: false,
  status: 0,
  error: "Couldn't reach DocChat. Check your connection and try again.",
};
const FALLBACK = 'Something went wrong. Please try again.';

function toError(status: number, body: unknown): ApiError {
  const parsed = body as Partial<ErrorResponse> | null;
  return {
    ok: false,
    status,
    error: typeof parsed?.error === 'string' ? parsed.error : FALLBACK,
    ...(typeof parsed?.code === 'string' ? { code: parsed.code } : {}),
    ...(typeof parsed?.resetAt === 'string' ? { resetAt: parsed.resetAt } : {}),
  };
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Sent to the login page when a session ends. */
export const SESSION_ENDED = 'docchat:session-ended';

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      ...(init.signal ? { signal: init.signal } : {}),
      ...(init.body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }
        : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return OFFLINE;
  }
  const body = await readJson(res);
  if (res.status === 401 && !path.startsWith('/auth/')) {
    window.dispatchEvent(new Event(SESSION_ENDED));
  }
  if (!res.ok) return toError(res.status, body);
  return { ok: true, data: body as T };
}

/**
 * Uploads one file with progress. fetch can't report upload progress, so
 * this uses XMLHttpRequest.
 */
export function uploadFile<T>(
  path: string,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<ApiResult<T>> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onerror = () => resolve(OFFLINE);
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = xhr.responseText ? (JSON.parse(xhr.responseText) as unknown) : null;
      } catch {
        body = null;
      }
      resolve(
        xhr.status >= 200 && xhr.status < 300
          ? { ok: true, data: body as T }
          : toError(xhr.status, body),
      );
    };
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}

/**
 * Asks a question. Checks the server makes before answering (quotas, a
 * missing conversation) come back as a JSON error; after that the reply is
 * a stream of server-sent events, passed to onEvent as they arrive.
 */
export async function streamAnswer(
  conversationId: string,
  body: { content: string; documentIds?: string[] },
  onEvent: (event: AnswerEvent) => void,
  signal: AbortSignal,
): Promise<ApiError | null> {
  let res: Response;
  try {
    res = await fetch(`/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    return OFFLINE;
  }
  if (!res.ok || !res.body) return toError(res.status, await readJson(res));

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<string>;
    try {
      chunk = await reader.read();
    } catch {
      return signal.aborted ? null : OFFLINE;
    }
    if (chunk.done) break;
    buffer += chunk.value;
    // Events end with a blank line.
    let end = buffer.indexOf('\n\n');
    while (end !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (event && data) {
        try {
          onEvent({ event, data: JSON.parse(data) as unknown } as AnswerEvent);
        } catch {
          // A malformed event is skipped; the answer event decides the outcome.
        }
      }
      end = buffer.indexOf('\n\n');
    }
  }
  return null;
}

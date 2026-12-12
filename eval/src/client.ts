// A minimal DocChat api client for the eval: one user, one session cookie.
// It talks to the api the way the web app does, through the same routes.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AnswerEvent,
  ChatErrorCode,
  DocumentDto,
  DocumentResponse,
  DocumentStatusResponse,
  MeResponse,
  MessageDto,
} from '@docchat/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`api answered ${status}`);
  }
}

export type AskResult =
  { kind: 'answer'; answer: MessageDto } | { kind: 'error'; code: ChatErrorCode; error: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class EvalUser {
  private cookie = '';
  readonly email = `eval-${randomBytes(6).toString('hex')}@docchat.test`;
  // Generated here, kept in memory only, used to delete the account at the end.
  private readonly password = randomBytes(18).toString('base64url');
  id = '';

  constructor(
    private readonly baseUrl: string,
    private readonly origin: string,
  ) {}

  private async request(method: string, route: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { origin: this.origin };
    if (this.cookie) headers.cookie = this.cookie;
    let payload: FormData | string | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const setCookie = res.headers.getSetCookie();
    if (setCookie.length > 0) {
      this.cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
    }
    return res;
  }

  private async json<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await this.request(method, route, body);
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return (await res.json()) as T;
  }

  /** The HTTP status of a GET, for the cross-tenant checks. */
  async statusOf(route: string): Promise<number> {
    const res = await this.request('GET', route);
    await res.body?.cancel();
    return res.status;
  }

  async signUp(): Promise<void> {
    const credentials = { email: this.email, password: this.password };
    await this.json('POST', '/auth/signup', credentials);
    const me = await this.json<MeResponse>('POST', '/auth/login', credentials);
    this.id = me.user.id;
  }

  async deleteAccount(): Promise<void> {
    const res = await this.request('DELETE', '/auth/account', { password: this.password });
    if (!res.ok) throw new ApiError(res.status, await res.text());
  }

  async upload(file: string, newVersionOf?: string): Promise<DocumentDto> {
    const form = new FormData();
    form.append(
      'file',
      new Blob([readFileSync(file)], { type: 'application/pdf' }),
      path.basename(file),
    );
    const route = newVersionOf ? `/documents/${newVersionOf}/versions` : '/documents';
    return (await this.json<DocumentResponse>('POST', route, form)).document;
  }

  async document(id: string): Promise<DocumentDto> {
    return (await this.json<DocumentResponse>('GET', `/documents/${id}`)).document;
  }

  /** Waits until the newest version is read and its summary has settled. */
  async waitForDocument(id: string, timeoutMs = 15 * 60_000): Promise<DocumentDto> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = await this.json<DocumentStatusResponse>('GET', `/documents/${id}/status`);
      if (status.status === 'failed') {
        throw new Error(`document ${id} failed to ingest: ${status.errorMessage ?? 'no message'}`);
      }
      if (status.status === 'ready') {
        const doc = await this.document(id);
        const latest = doc.versions[0];
        // Summaries call the LLM too; questions wait so they don't compete for quota.
        if (latest && !['pending', 'waiting'].includes(latest.summaryStatus)) return doc;
      }
      await sleep(2000);
    }
    throw new Error(`document ${id} wasn't ready in time`);
  }

  async ask(question: string, documentIds?: string[]): Promise<AskResult> {
    const { conversation } = await this.json<{ conversation: { id: string } }>(
      'POST',
      '/conversations',
      {},
    );
    const res = await this.request('POST', `/conversations/${conversation.id}/messages`, {
      content: question,
      ...(documentIds ? { documentIds } : {}),
    });
    const text = await res.text();
    if (!res.ok && !text.includes('event:')) {
      // Limits are refused before the stream starts, as plain JSON.
      const body = JSON.parse(text) as { code?: ChatErrorCode; error?: string };
      if (body.code) return { kind: 'error', code: body.code, error: body.error ?? '' };
      throw new ApiError(res.status, text);
    }
    for (const block of text.split('\n\n')) {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!event || !data) continue;
      const parsed = { event, data: JSON.parse(data) as unknown } as AnswerEvent;
      if (parsed.event === 'answer') return { kind: 'answer', answer: parsed.data.answer };
      if (parsed.event === 'error') {
        return { kind: 'error', code: parsed.data.code, error: parsed.data.error };
      }
    }
    throw new Error('the answer stream ended without an answer');
  }
}

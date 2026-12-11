import { randomBytes } from 'node:crypto';
import { rowsOwnedBy, tablesMentioning } from '@docchat/db/testing';
import { createEmbedder, createReranker } from '@docchat/models';
import {
  CHAT_MESSAGES,
  silentLogger,
  type ConversationResponse,
  type DocumentResponse,
  type MessageDto,
  type MeResponse,
  type UsageResponse,
} from '@docchat/shared';
import { processIngestJob } from '@docchat/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  loggedInUser,
  sessionCookieFrom,
  startTestServer,
  type TestServer,
} from '../../test/server';
import type { JsonRequest, LLM } from '@docchat/llm';

const embedder = createEmbedder({ model: 'Xenova/bge-small-en-v1.5' });
const reranker = createReranker({ model: 'Xenova/ms-marco-MiniLM-L-6-v2' });

// Only the boiler manual knows the fault code. Each copy carries a unique
// serial, in the sentence the answers quote, so a leftover of this copy can
// be found anywhere in the shared test database without matching other
// tests' rows.
const newSerial = () => `SN${randomBytes(6).toString('hex').toUpperCase()}`;
const boilerText = (serial: string) =>
  `Boiler manual. If the display of boiler ${serial} shows fault code ZEPHYR-4471, ` +
  'reset the pressure valve and call the engineer on 0161 555 0199.';
const LEASE =
  'Lease agreement. The monthly rent is 1,200 EUR and the deposit is two months of rent.';

/** Cites whichever chunks hold the code and the rent, if the prompt has them. */
function citingLlm() {
  const llm: LLM & { prompts: string[] } = {
    provider: 'fake',
    model: 'fake',
    configured: true,
    prompts: [],
    completeJson(request: JsonRequest) {
      const prompt = request.messages.map((m) => m.content).join('\n');
      llm.prompts.push(prompt);
      const blocks = prompt.split('</document>');
      const handle = (text: string) =>
        /<document id="(C\d+)">/.exec(blocks.find((b) => b.includes(text)) ?? '')?.[1];
      // Answers only what the question asks about.
      const question = /^Question: (.*)$/m.exec(prompt)?.[1] ?? '';
      const claims = [
        {
          asks: 'ZEPHYR-4471',
          needle: 'ZEPHYR-4471',
          text: 'Code ZEPHYR-4471 means: reset the pressure valve.',
          quote: /boiler SN\w+ shows fault code ZEPHYR-4471/.exec(prompt)?.[0] ?? '',
        },
        {
          asks: 'rent',
          needle: '1,200 EUR',
          text: 'The rent is 1,200 EUR.',
          quote: 'The monthly rent is 1,200 EUR',
        },
      ].flatMap((c) => {
        const id = question.includes(c.asks) ? handle(c.needle) : undefined;
        return id
          ? [{ text: c.text, citations: [{ chunk_id: id, quote: c.quote }], conflicts_with: [] }]
          : [];
      });
      return Promise.resolve({
        json: { claims, insufficient_evidence: claims.length === 0 },
        usage: null,
      });
    },
  };
  return llm;
}

const form = (name: string, text: string) => {
  const data = new FormData();
  data.append('file', new Blob([text]), name);
  return data;
};

describe('deletion', () => {
  const llm = citingLlm();
  let server: TestServer;

  const login = async () => {
    const { cookie, email } = await loggedInUser(server);
    const me = (await server.request('/auth/me', { cookie })).body as MeResponse;
    return { cookie, email, id: me.user.id };
  };
  type User = Awaited<ReturnType<typeof login>>;

  const upload = async (user: User, name: string, text: string) => {
    const res = await server.request('/documents', {
      method: 'POST',
      cookie: user.cookie,
      form: form(name, text),
    });
    expect(res.status).toBe(201);
    return (res.body as DocumentResponse).document;
  };
  const jobOf = async (user: User, versionId: string) => {
    const id = await server.db.withUser(user.id, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        'SELECT id FROM ingestion_jobs WHERE version_id = $1 ORDER BY created_at DESC LIMIT 1',
        [versionId],
      );
      return rows[0]?.id;
    });
    if (!id) throw new Error('no ingestion job');
    return id;
  };
  /** Uploads and ingests at once, as the worker would. */
  const ready = async (user: User, name: string, text: string) => {
    const doc = await upload(user, name, text);
    const versionId = doc.versions[0]?.id ?? '';
    await processIngestJob(
      { db: server.db, logger: silentLogger, config: server.config, embedder },
      {
        userId: user.id,
        documentId: doc.id,
        versionId,
        ingestionJobId: await jobOf(user, versionId),
      },
    );
    return { ...doc, versionId };
  };
  const ask = async (user: User, conversationId: string, content: string) => {
    const res = await server.request(`/conversations/${conversationId}/messages`, {
      method: 'POST',
      cookie: user.cookie,
      body: { content },
    });
    const data = /^event: answer\ndata: (.*)$/m.exec(res.body as string)?.[1];
    if (!data) throw new Error(`no answer event: ${res.status}`);
    return (JSON.parse(data) as { answer: MessageDto }).answer;
  };
  const conversation = async (user: User) =>
    (
      (await server.request('/conversations', { method: 'POST', cookie: user.cookie, body: {} }))
        .body as { conversation: { id: string } }
    ).conversation.id;
  const remove = (user: User, documentId: string) =>
    server.request(`/documents/${documentId}`, { method: 'DELETE', cookie: user.cookie });

  beforeAll(async () => {
    server = await startTestServer({ DAILY_LLM_CALL_CAP: '100000' }, { llm, embedder, reranker });
  }, 120_000);

  afterAll(async () => {
    await server.close();
  });

  describe('DELETE /documents/:id', () => {
    it('leaves nothing of the document anywhere, and answers that cited it are removed', async () => {
      const serial = newSerial();
      const BOILER = boilerText(serial);
      const user = await login();
      const boiler = await ready(user, 'boiler manual.txt', BOILER);
      const lease = await ready(user, 'lease.txt', LEASE);
      const conversationId = await conversation(user);

      const fault = await ask(user, conversationId, 'What does fault code ZEPHYR-4471 mean?');
      expect(fault.citations.map((c) => c.documentName)).toEqual(['boiler manual']);
      // One answer citing both documents.
      const both = await ask(
        user,
        conversationId,
        'What does ZEPHYR-4471 mean, and how much is the monthly rent?',
      );
      expect(both.citations.map((c) => c.documentName).sort()).toEqual(['boiler manual', 'lease']);
      const rent = await ask(user, conversationId, 'How much is the monthly rent?');
      expect(rent.citations.map((c) => c.documentName)).toEqual(['lease']);
      // Something is still queued for it: the upload's pg-boss job.
      expect(await tablesMentioning([boiler.id])).toContain('pgboss.job: ' + boiler.id);

      // The confirmation can say exactly what goes: two answers cited it.
      const preview = await server.request(`/documents/${boiler.id}/delete-preview`, {
        cookie: user.cookie,
      });
      expect(preview.body).toEqual({
        versions: 1,
        bytes: Buffer.byteLength(BOILER),
        answers: 2,
      });

      const res = await remove(user, boiler.id);
      expect(res.status).toBe(204);

      // Gone from every table, the queue included: ids, chunk text,
      // embeddings (by chunk), file bytes (as hex) and quotes.
      expect(await tablesMentioning([boiler.id, boiler.versionId, serial])).toEqual([]);

      const history = (
        await server.request(`/conversations/${conversationId}`, { cookie: user.cookie })
      ).body as ConversationResponse;
      const answers = history.messages.filter((m) => m.role === 'assistant');
      expect(answers.map((m) => [m.status, m.content, m.claims, m.citations.length])).toEqual([
        ['removed', CHAT_MESSAGES.removed, null, 0],
        ['removed', CHAT_MESSAGES.removed, null, 0],
        ['complete', 'The rent is 1,200 EUR. [1]', expect.anything(), 1],
      ]);
      // The user's own questions stay.
      expect(history.messages.filter((m) => m.role === 'user')).toHaveLength(3);

      // The lease is untouched and still answers.
      expect((await server.request(`/documents/${lease.id}`, { cookie: user.cookie })).status).toBe(
        200,
      );
      expect(
        (await server.request(`/documents/${boiler.id}`, { cookie: user.cookie })).status,
      ).toBe(404);

      // A question only the deleted document could answer now abstains,
      // and its text never reaches the LLM.
      llm.prompts.length = 0;
      const after = await ask(
        user,
        await conversation(user),
        'What does fault code ZEPHYR-4471 mean?',
      );
      expect(after).toMatchObject({ status: 'abstained', content: CHAT_MESSAGES.abstain });
      expect(llm.prompts.join('\n')).not.toContain(serial);

      const usage = (await server.request('/usage', { cookie: user.cookie })).body as UsageResponse;
      expect(usage.storage.usedBytes).toBe(Buffer.byteLength(LEASE));
      expect(usage.documents.count).toBe(1);
    }, 180_000);

    it('removes every version, superseded ones included', async () => {
      const serial = newSerial();
      const BOILER = boilerText(serial);
      const user = await login();
      const doc = await ready(user, 'boiler manual.txt', BOILER);
      const v2 = await server.request(`/documents/${doc.id}/versions`, {
        method: 'POST',
        cookie: user.cookie,
        form: form('boiler manual.txt', `${BOILER} Service it every year.`),
      });
      const v2Id = (v2.body as DocumentResponse).document.versions[0]?.id ?? '';
      expect((await remove(user, doc.id)).status).toBe(204);
      expect(await tablesMentioning([doc.id, doc.versionId, v2Id, serial])).toEqual([]);
    }, 120_000);

    it('lets a running ingestion finish without bringing the document back', async () => {
      const serial = newSerial();
      const BOILER = boilerText(serial);
      const user = await login();
      const doc = await upload(user, 'boiler manual.txt', BOILER);
      const versionId = doc.versions[0]?.id ?? '';
      const ingestionJobId = await jobOf(user, versionId);
      await processIngestJob(
        {
          db: server.db,
          logger: silentLogger,
          config: server.config,
          embedder,
          // The user deletes the document while it is being parsed.
          pipeline: async () => {
            expect((await remove(user, doc.id)).status).toBe(204);
            return {
              chunks: [
                {
                  content: BOILER,
                  contentType: 'text',
                  pageStart: null,
                  pageEnd: null,
                  locator: { kind: 'section', section: null, paragraphStart: 1, paragraphEnd: 1 },
                  boxMap: null,
                  headingPath: [],
                  tokenCount: 30,
                },
              ],
              pageCount: null,
              ocrPages: [],
            };
          },
        },
        { userId: user.id, documentId: doc.id, versionId, ingestionJobId },
      );
      expect(await tablesMentioning([doc.id, versionId, serial])).toEqual([]);
    }, 120_000);

    it("returns 404 for another user's document and leaves it alone", async () => {
      const serial = newSerial();
      const BOILER = boilerText(serial);
      const alice = await login();
      const bob = await login();
      const doc = await upload(alice, 'boiler manual.txt', BOILER);
      expect((await remove(bob, doc.id)).status).toBe(404);
      const preview = await server.request(`/documents/${doc.id}/delete-preview`, {
        cookie: bob.cookie,
      });
      expect(preview.status).toBe(404);
      expect((await remove(bob, 'not-a-uuid')).status).toBe(404);
      expect((await server.request(`/documents/${doc.id}`, { cookie: alice.cookie })).status).toBe(
        200,
      );
      expect((await server.request(`/documents/${doc.id}`, { method: 'DELETE' })).status).toBe(401);
    });
  });

  it('lets nothing cache user data, so a deleted document is never served from a copy', async () => {
    const user = await login();
    for (const path of ['/documents', '/usage', '/conversations', '/auth/me']) {
      const res = await server.request(path, { cookie: user.cookie });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('cache-control'), path).toBe('private, no-store');
      expect(res.headers.get('etag'), path).toBeNull();
    }
  });

  describe('DELETE /auth/account', () => {
    it('deletes every row the user owns, and nothing of anyone else', async () => {
      const serial = newSerial();
      const BOILER = boilerText(serial);
      const user = await login();
      const other = await login();
      await ready(user, 'boiler manual.txt', BOILER);
      await upload(user, 'lease.txt', LEASE);
      await ask(user, await conversation(user), 'What does fault code ZEPHYR-4471 mean?');
      const othersDoc = await upload(other, 'lease.txt', LEASE);
      // A second session, as from another device.
      const login2 = await server.request('/auth/login', {
        method: 'POST',
        body: { email: user.email, password: 'correct horse battery' },
      });
      const secondCookie = sessionCookieFrom(login2.setCookies);
      expect(secondCookie).not.toBeNull();
      expect((await rowsOwnedBy(user.id)).length).toBeGreaterThan(5);

      // The password is asked again.
      const missing = await server.request('/auth/account', {
        method: 'DELETE',
        cookie: user.cookie,
      });
      expect(missing.status).toBe(400);
      const wrong = await server.request('/auth/account', {
        method: 'DELETE',
        cookie: user.cookie,
        body: { password: 'not my password' },
      });
      expect(wrong.status).toBe(403);
      expect((await server.request('/auth/me', { cookie: user.cookie })).status).toBe(200);

      const res = await server.request('/auth/account', {
        method: 'DELETE',
        cookie: user.cookie,
        body: { password: 'correct horse battery' },
      });
      expect(res.status).toBe(204);
      expect(res.setCookies.some((c) => c.startsWith('docchat_session=;'))).toBe(true);

      expect(await rowsOwnedBy(user.id)).toEqual([]);
      expect(await tablesMentioning([user.id, user.email, serial])).toEqual([]);
      for (const cookie of [user.cookie, secondCookie ?? '']) {
        expect((await server.request('/auth/me', { cookie })).status).toBe(401);
      }
      // The other user is untouched.
      expect(
        (await server.request(`/documents/${othersDoc.id}`, { cookie: other.cookie })).status,
      ).toBe(200);
      expect((await rowsOwnedBy(other.id)).length).toBeGreaterThan(0);
    }, 180_000);

    it('needs a session', async () => {
      const res = await server.request('/auth/account', {
        method: 'DELETE',
        body: { password: 'correct horse battery' },
      });
      expect(res.status).toBe(401);
    });
  });
});

import { createEmbedder, createReranker } from '@docchat/models';
import {
  CHAT_MESSAGES,
  silentLogger,
  type ConversationResponse,
  type DocumentDto,
  type DocumentResponse,
  type MessageDto,
  type MeResponse,
  type UsageResponse,
} from '@docchat/shared';
import { processIngestJob } from '@docchat/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loggedInUser, startTestServer, type TestServer } from '../../test/server';
import type { JsonRequest, LLM } from '@docchat/llm';

const embedder = createEmbedder({ model: 'Xenova/bge-small-en-v1.5' });
const reranker = createReranker({ model: 'Xenova/ms-marco-MiniLM-L-6-v2' });

const V1 =
  'Lease agreement for Flat 4, 12 Canal Street. The monthly rent is 1,200 EUR. ' +
  'The parking space number is P-17 in the basement garage.';
const V2 =
  'Lease agreement for Flat 4, 12 Canal Street. The monthly rent is 1,350 EUR. ' +
  'Bicycles are stored in the shed in the courtyard.';
const RECIPE =
  'Sourdough bread. Mix 500 g of flour with 350 g of water and 100 g of starter. ' +
  'Fold the dough every hour and bake at 240 degrees for forty minutes.';

/**
 * Answers from P-17 if the prompt contains it, and otherwise finds nothing,
 * as a careful model would. Records every prompt.
 */
function parkingLlm() {
  const prompts: string[] = [];
  const llm: LLM & { prompts: string[] } = {
    provider: 'fake',
    model: 'fake',
    configured: true,
    prompts,
    completeJson(request: JsonRequest) {
      const prompt = request.messages.map((m) => m.content).join('\n');
      prompts.push(prompt);
      const block = prompt.split('</document>').find((b) => b.includes('P-17'));
      const handle = /<document id="(C\d+)">/.exec(block ?? '')?.[1];
      const json = handle
        ? {
            claims: [
              {
                text: 'Your parking space is P-17.',
                citations: [{ chunk_id: handle, quote: 'parking space number is P-17' }],
                conflicts_with: [],
              },
            ],
            insufficient_evidence: false,
          }
        : { claims: [], insufficient_evidence: true };
      return Promise.resolve({ json, usage: null });
    },
  };
  return llm;
}

const form = (name: string, text: string) => {
  const data = new FormData();
  data.append('file', new Blob([text]), name);
  return data;
};

describe('document versions', () => {
  const llm = parkingLlm();
  let server: TestServer;

  const login = async (on: TestServer = server) => {
    const { cookie } = await loggedInUser(on);
    const me = (await on.request('/auth/me', { cookie })).body as MeResponse;
    return { cookie, id: me.user.id };
  };
  type User = Awaited<ReturnType<typeof login>>;

  const upload = async (user: User, name: string, text: string, on: TestServer = server) => {
    const res = await on.request('/documents', {
      method: 'POST',
      cookie: user.cookie,
      form: form(name, text),
    });
    expect(res.status).toBe(201);
    return (res.body as DocumentResponse).document;
  };
  const uploadVersion = async (
    user: User,
    documentId: string,
    name: string,
    text: string,
    on: TestServer = server,
  ) => {
    const res = await on.request(`/documents/${documentId}/versions`, {
      method: 'POST',
      cookie: user.cookie,
      form: form(name, text),
    });
    expect(res.status).toBe(201);
    return (res.body as DocumentResponse).document;
  };
  const getDoc = async (user: User, id: string, on: TestServer = server) =>
    (await on.request(`/documents/${id}`, { cookie: user.cookie })).body as DocumentResponse;

  /** Runs the ingestion job of a version now, as the worker would. */
  const ingest = async (user: User, versionId: string, on: TestServer = server) => {
    const job = await on.db.withUser(user.id, async (tx) => {
      const { rows } = await tx.query<{ id: string; document_id: string }>(
        `SELECT j.id, v.document_id FROM ingestion_jobs j
         JOIN document_versions v ON v.id = j.version_id
         WHERE j.version_id = $1 ORDER BY j.created_at DESC LIMIT 1`,
        [versionId],
      );
      return rows[0];
    });
    if (!job) throw new Error('no ingestion job');
    await processIngestJob(
      { db: on.db, logger: silentLogger, config: on.config, embedder },
      { userId: user.id, documentId: job.document_id, versionId, ingestionJobId: job.id },
    );
  };
  const chunkCount = (user: User, versionId: string, on: TestServer = server) =>
    on.db.withUser(user.id, async (tx) => {
      const { rows } = await tx.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM chunks WHERE version_id = $1',
        [versionId],
      );
      return rows[0]?.n ?? 0;
    });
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
  const versionOf = (doc: DocumentDto, n: number) => {
    const v = doc.versions.find((x) => x.versionNumber === n);
    if (!v) throw new Error(`no version ${n}`);
    return v;
  };

  beforeAll(async () => {
    server = await startTestServer({ DAILY_LLM_CALL_CAP: '100000' }, { llm, embedder, reranker });
  }, 120_000);

  afterAll(async () => {
    await server.close();
  });

  it('answers from the old version until the new one is ingested, then only from the new one', async () => {
    const user = await login();
    const doc = await upload(user, 'lease.txt', V1);
    const v1 = versionOf(doc, 1);
    await ingest(user, v1.id);

    // Version 2 is uploaded but not ingested yet: version 1 stays current.
    const pending = await uploadVersion(user, doc.id, 'lease.txt', V2);
    const v2 = versionOf(pending, 2);
    expect(pending.versions.map((v) => [v.versionNumber, v.isCurrent, v.status])).toEqual([
      [2, false, 'queued'],
      [1, true, 'ready'],
    ]);
    const conversationId = await conversation(user);
    const before = await ask(user, conversationId, 'What is the number of my parking space?');
    expect(before).toMatchObject({
      status: 'complete',
      content: 'Your parking space is P-17. [1]',
    });
    expect(before.citations[0]).toMatchObject({ versionNumber: 1, superseded: false });

    // Version 2 finishes: it becomes current, and version 1's chunks and file go.
    await ingest(user, v2.id);
    const after = (await getDoc(user, doc.id)).document;
    expect(after.versions.map((v) => [v.versionNumber, v.isCurrent, v.status])).toEqual([
      [2, true, 'ready'],
      [1, false, 'ready'],
    ]);
    expect(await chunkCount(user, v1.id)).toBe(0);
    expect(await chunkCount(user, v2.id)).toBeGreaterThan(0);
    const file = await server.request(`/documents/${doc.id}/versions/${v1.id}/file`, {
      cookie: user.cookie,
    });
    expect(file.status).toBe(404);
    const usage = (await server.request('/usage', { cookie: user.cookie })).body as UsageResponse;
    expect(usage.storage.usedBytes).toBe(Buffer.byteLength(V2));

    // A question only version 1 answered now abstains, and no prompt has the old text.
    llm.prompts.length = 0;
    const now = await ask(user, conversationId, 'What is the number of my parking space?');
    expect(now).toMatchObject({ status: 'abstained', content: CHAT_MESSAGES.abstain });
    expect(llm.prompts.join('\n')).not.toContain('P-17');

    // The old answer stays, its citation marked superseded with the stored quote.
    const history = (
      await server.request(`/conversations/${conversationId}`, { cookie: user.cookie })
    ).body as ConversationResponse;
    const old = history.messages[1];
    expect(old?.content).toBe('Your parking space is P-17. [1]');
    expect(old?.citations[0]).toMatchObject({
      versionNumber: 1,
      superseded: true,
      quote: 'parking space number is P-17',
      chunkId: null,
    });
  }, 120_000);

  it('keeps a newer version current when an older upload finishes later', async () => {
    const user = await login();
    const doc = await upload(user, 'lease.txt', V1);
    await ingest(user, versionOf(doc, 1).id);
    await uploadVersion(user, doc.id, 'lease.txt', V2);
    const both = await uploadVersion(user, doc.id, 'lease.txt', `${V2} Pets are allowed.`);
    const v2 = versionOf(both, 2);
    const v3 = versionOf(both, 3);
    await ingest(user, v3.id);
    await ingest(user, v2.id);
    const after = (await getDoc(user, doc.id)).document;
    expect(after.versions.map((v) => [v.versionNumber, v.isCurrent])).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
    expect(await chunkCount(user, v2.id)).toBe(0);
  }, 120_000);

  it('keeps old files when version history is on, and counts them toward storage', async () => {
    const own = await startTestServer({ VERSION_HISTORY_ENABLED: 'true' }, { embedder, reranker });
    try {
      const user = await login(own);
      const doc = await upload(user, 'lease.txt', V1, own);
      const v1 = versionOf(doc, 1);
      await ingest(user, v1.id, own);
      const v2 = versionOf(await uploadVersion(user, doc.id, 'lease.txt', V2, own), 2);
      await ingest(user, v2.id, own);
      const file = await own.request(`/documents/${doc.id}/versions/${v1.id}/file`, {
        cookie: user.cookie,
      });
      expect(file.status).toBe(200);
      expect(file.body).toBe(V1);
      expect(await chunkCount(user, v1.id, own)).toBe(0);
      const usage = (await own.request('/usage', { cookie: user.cookie })).body as UsageResponse;
      expect(usage.storage.usedBytes).toBe(Buffer.byteLength(V1) + Buffer.byteLength(V2));
    } finally {
      await own.close();
    }
  }, 120_000);

  describe('suggesting an earlier version', () => {
    it('suggests one by file name on upload and merges on request', async () => {
      const user = await login();
      const first = await upload(user, 'Lease 2024 final.txt', V1);
      await ingest(user, versionOf(first, 1).id);
      const second = await upload(user, 'lease_2025_v2.txt', V2);
      expect(second.suggestion).toEqual({
        documentId: first.id,
        title: 'Lease 2024 final',
        reasons: ['filename', 'title'],
      });

      // Ingested before the user chooses: the merge makes it current at once.
      const moving = versionOf(second, 1);
      await ingest(user, moving.id);
      const merged = await server.request(`/documents/${second.id}/merge`, {
        method: 'POST',
        cookie: user.cookie,
        body: { into: first.id },
      });
      expect(merged.status).toBe(200);
      const doc = (merged.body as DocumentResponse).document;
      expect(doc.id).toBe(first.id);
      expect(doc.versions.map((v) => [v.id, v.versionNumber, v.isCurrent])).toEqual([
        [moving.id, 2, true],
        [versionOf(first, 1).id, 1, false],
      ]);
      expect(await chunkCount(user, versionOf(first, 1).id)).toBe(0);
      expect(
        (await server.request(`/documents/${second.id}`, { cookie: user.cookie })).status,
      ).toBe(404);
      const list = (await server.request('/documents', { cookie: user.cookie })).body as {
        documents: DocumentDto[];
      };
      expect(list.documents.map((d) => d.id)).toEqual([first.id]);
    }, 120_000);

    it('lets a merged upload become current when its ingestion finishes', async () => {
      const user = await login();
      const first = await upload(user, 'lease.txt', V1);
      await ingest(user, versionOf(first, 1).id);
      const second = await upload(user, 'lease.txt', V2);
      const moving = versionOf(second, 1);
      await server.request(`/documents/${second.id}/merge`, {
        method: 'POST',
        cookie: user.cookie,
        body: { into: first.id },
      });
      // The queued job still names the old document; the worker follows the version.
      await ingest(user, moving.id);
      const doc = (await getDoc(user, first.id)).document;
      expect(doc.versions.map((v) => [v.versionNumber, v.isCurrent, v.status])).toEqual([
        [2, true, 'ready'],
        [1, false, 'ready'],
      ]);
      expect(await chunkCount(user, moving.id)).toBeGreaterThan(0);
    }, 120_000);

    it('finds one by content after ingestion, and drops a name match whose content differs', async () => {
      const user = await login();
      const lease = await upload(user, 'contract.txt', V1);
      await ingest(user, versionOf(lease, 1).id);

      // Same content, unrelated name: suggested once the content is known.
      const copy = await upload(user, 'scan from printer.txt', V1);
      expect(copy.suggestion).toBeNull();
      await ingest(user, versionOf(copy, 1).id);
      expect((await getDoc(user, copy.id)).document.suggestion).toMatchObject({
        documentId: lease.id,
        reasons: ['content'],
      });

      // Same name, unrelated content: suggested by name, then dropped.
      const recipe = await upload(user, 'contract.txt', RECIPE);
      expect(recipe.suggestion?.documentId).toBe(lease.id);
      await ingest(user, versionOf(recipe, 1).id);
      expect((await getDoc(user, recipe.id)).document.suggestion).toBeNull();
    }, 120_000);

    it('keeps a document separate for good when the user says so', async () => {
      const user = await login();
      const first = await upload(user, 'lease.txt', V1);
      await ingest(user, versionOf(first, 1).id);
      const second = await upload(user, 'lease.txt', V1);
      const kept = await server.request(`/documents/${second.id}/keep-separate`, {
        method: 'POST',
        cookie: user.cookie,
      });
      expect((kept.body as DocumentResponse).document.suggestion).toBeNull();
      await ingest(user, versionOf(second, 1).id);
      expect((await getDoc(user, second.id)).document.suggestion).toBeNull();
    }, 120_000);

    it('refuses merges that make no sense', async () => {
      const user = await login();
      const a = await upload(user, 'a.txt', V1);
      const b = await upload(user, 'b.txt', V2);
      await uploadVersion(user, b.id, 'b.txt', RECIPE);
      const merge = (source: string, into: unknown) =>
        server.request(`/documents/${source}/merge`, {
          method: 'POST',
          cookie: user.cookie,
          body: { into },
        });
      expect((await merge(a.id, a.id)).status).toBe(409);
      expect((await merge(b.id, a.id)).status).toBe(409);
      expect((await merge(a.id, 'not-a-uuid')).status).toBe(404);
    }, 60_000);
  });

  describe('isolation', () => {
    it("never touches another user's documents", async () => {
      const alice = await login();
      const bob = await login();
      const aliceDoc = await upload(alice, 'lease.txt', V1);
      const bobDoc = await upload(bob, 'lease.txt', V1);
      // Bob's upload is not suggested as a version of Alice's document.
      expect(bobDoc.suggestion).toBeNull();

      const version = await server.request(`/documents/${aliceDoc.id}/versions`, {
        method: 'POST',
        cookie: bob.cookie,
        form: form('lease.txt', V2),
      });
      expect(version.status).toBe(404);
      for (const [source, into] of [
        [aliceDoc.id, bobDoc.id],
        [bobDoc.id, aliceDoc.id],
      ]) {
        const res = await server.request(`/documents/${source}/merge`, {
          method: 'POST',
          cookie: bob.cookie,
          body: { into },
        });
        expect(res.status).toBe(404);
      }
      const keep = await server.request(`/documents/${aliceDoc.id}/keep-separate`, {
        method: 'POST',
        cookie: bob.cookie,
      });
      expect(keep.status).toBe(404);
      expect((await getDoc(alice, aliceDoc.id)).document.versions).toHaveLength(1);
      expect((await getDoc(bob, bobDoc.id)).document.versions).toHaveLength(1);
    }, 60_000);
  });
});

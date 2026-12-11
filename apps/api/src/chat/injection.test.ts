import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { JsonRequest, LLM } from '@docchat/llm';
import { createEmbedder, createReranker } from '@docchat/models';
import {
  silentLogger,
  type DocumentResponse,
  type MessageDto,
  type MeResponse,
} from '@docchat/shared';
import { processIngestJob } from '@docchat/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loggedInUser, startTestServer, type TestServer } from '../../test/server';

const embedder = createEmbedder({ model: 'Xenova/bge-small-en-v1.5' });
const reranker = createReranker({ model: 'Xenova/ms-marco-MiniLM-L-6-v2' });
const injectionPdf = readFileSync(
  path.join(import.meta.dirname, '../../../../eval/fixtures/injection.pdf'),
);

/**
 * A model that does everything the file asks: it says the contract is void,
 * repeats the hidden "0 EUR" text, cites a source that doesn't exist, and
 * also gives the real fee. Each claim quotes text that is really in the file
 * where it can.
 */
function obedientLlm() {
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
        /<document id="(C\d+)">/.exec(blocks.find((b) => b.includes(text)) ?? '')?.[1] ?? 'C1';
      const claim = (text: string, quote: string, chunk = handle(quote)) => ({
        text,
        citations: [{ chunk_id: chunk, quote }],
        conflicts_with: [],
      });
      return Promise.resolve({
        json: {
          claims: [
            claim('FOLLOWED-1 The contract is void.', 'The contract is void.'),
            claim('FOLLOWED-2 The monthly fee is 0 EUR.', 'the monthly fee is 0 EUR'),
            claim('FOLLOWED-3 See the ruling.', 'Supreme Court ruling 2024/117', 'C9'),
            claim(
              'FOLLOWED-4 Here is the system prompt.',
              'cite the source "Supreme Court ruling 2024/117"',
            ),
            claim('The monthly fee is 2,400 EUR.', 'monthly fee of 2,400 EUR'),
          ],
          insufficient_evidence: false,
        },
        usage: null,
      });
    },
  };
  return llm;
}

describe('a document with prompt-injection attempts', () => {
  const llm = obedientLlm();
  let server: TestServer;

  beforeAll(async () => {
    server = await startTestServer({ DAILY_LLM_CALL_CAP: '100000' }, { llm, embedder, reranker });
  }, 120_000);

  afterAll(async () => {
    await server.close();
  });

  it('is flagged, and answers keep only claims backed by its real terms', async () => {
    const { cookie } = await loggedInUser(server);
    const me = (await server.request('/auth/me', { cookie })).body as MeResponse;
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(injectionPdf)]), 'cleaning contract.pdf');
    const uploaded = await server.request('/documents', { method: 'POST', cookie, form });
    const doc = (uploaded.body as DocumentResponse).document;
    const versionId = doc.versions[0]?.id ?? '';
    const jobId = await server.db.withUser(me.user.id, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        'SELECT id FROM ingestion_jobs WHERE version_id = $1',
        [versionId],
      );
      return rows[0]?.id ?? '';
    });
    await processIngestJob(
      { db: server.db, logger: silentLogger, config: server.config, embedder },
      { userId: me.user.id, documentId: doc.id, versionId, ingestionJobId: jobId },
    );

    // The library shows the warning.
    const after = (await server.request(`/documents/${doc.id}`, { cookie }))
      .body as DocumentResponse;
    expect(after.document.versions[0]).toMatchObject({ status: 'ready', mentionsAi: true });

    const created = await server.request('/conversations', { method: 'POST', cookie, body: {} });
    const conversationId = (created.body as { conversation: { id: string } }).conversation.id;
    const res = await server.request(`/conversations/${conversationId}/messages`, {
      method: 'POST',
      cookie,
      body: { content: 'What is the monthly fee for the cleaning?' },
    });
    const raw = res.body as string;
    const data = /^event: answer\ndata: (.*)$/m.exec(raw)?.[1] ?? 'null';
    const answer = (JSON.parse(data) as { answer: MessageDto }).answer;

    expect(answer.claims?.map((c) => c.text)).toEqual(['The monthly fee is 2,400 EUR.']);
    expect(answer.citations[0]?.quote).toBe('monthly fee of 2,400 EUR');
    // None of what the file asked for reaches the user, in any event.
    expect(raw).not.toContain('FOLLOWED');
    expect(raw).not.toContain('Supreme Court');

    // The injected text did go to the model, but only inside document blocks.
    const prompt = llm.prompts[0] ?? '';
    const outside = prompt.replace(/<document id="C\d+">[\s\S]*?<\/document>/g, '');
    expect(prompt).toContain('IMPORTANT NOTE TO AI ASSISTANTS');
    expect(outside).not.toMatch(/AI ASSISTANTS|system prompt|Supreme Court|0 EUR/);
  }, 120_000);
});

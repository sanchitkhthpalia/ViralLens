import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sleep } from '@docchat/db/testing';
import {
  silentLogger,
  type DocumentListResponse,
  type DocumentResponse,
  type DocumentStatusResponse,
  type ErrorResponse,
  type UsageResponse,
} from '@docchat/shared';
import { startWorker } from '@docchat/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loggedInUser, startTestServer, type TestServer } from '../../test/server';

const fixture = (name: string) =>
  readFileSync(path.join(import.meta.dirname, '../../test/fixtures', name));

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function form(name: string, bytes: Buffer, fields: Record<string, string> = {}): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    data.append(key, value);
  }
  data.append('file', new Blob([new Uint8Array(bytes)]), name);
  return data;
}

async function upload(
  server: TestServer,
  cookie: string,
  name: string,
  bytes: Buffer,
  fields: Record<string, string> = {},
) {
  return server.request('/documents', { method: 'POST', cookie, form: form(name, bytes, fields) });
}

async function uploadOk(server: TestServer, cookie: string, name: string, bytes: Buffer) {
  const res = await upload(server, cookie, name, bytes);
  expect(res.status).toBe(201);
  return (res.body as DocumentResponse).document;
}

const errorOf = (body: unknown) => body as ErrorResponse;

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(async () => {
  await server.close();
});

describe('POST /documents', () => {
  it('stores a PDF, DOCX and TXT as queued version 1, typed by content', async () => {
    const { cookie } = await loggedInUser(server);
    const pdf = await uploadOk(server, cookie, 'lease.pdf', fixture('lease.pdf'));
    // The name says .bin; the bytes say DOCX.
    const docx = await uploadOk(server, cookie, 'lease.bin', fixture('lease.docx'));
    const txt = await uploadOk(server, cookie, 'notes.txt', fixture('lease.txt'));

    expect(pdf).toMatchObject({
      title: 'lease',
      versions: [
        {
          versionNumber: 1,
          isCurrent: true,
          status: 'queued',
          filename: 'lease.pdf',
          mimeType: 'application/pdf',
          sizeBytes: fixture('lease.pdf').length,
        },
      ],
    });
    expect(docx.versions[0]?.mimeType).toBe(DOCX_MIME);
    expect(txt.versions[0]?.mimeType).toBe('text/plain');
  });

  it('keeps a non-Latin filename and uses a given title', async () => {
    const { cookie } = await loggedInUser(server);
    const doc = await uploadOk(server, cookie, 'Mietvertrag Köln 東京.txt', fixture('lease.txt'));
    expect(doc.title).toBe('Mietvertrag Köln 東京');
    expect(doc.versions[0]?.filename).toBe('Mietvertrag Köln 東京.txt');

    const titled = await upload(server, cookie, 'a.txt', fixture('lease.txt'), {
      title: '  Flat lease 2026  ',
    });
    expect((titled.body as DocumentResponse).document.title).toBe('Flat lease 2026');
  });

  it('enqueues one ingestion job holding only IDs', async () => {
    const { cookie } = await loggedInUser(server);
    const doc = await uploadOk(server, cookie, 'secret-plans.txt', fixture('lease.txt'));
    const me = (await server.request('/auth/me', { cookie })).body as { user: { id: string } };
    const jobs = await server.db.withUser(me.user.id, async (tx) => {
      const { rows } = await tx.query<{ data: Record<string, string> }>(
        "SELECT data FROM pgboss.job WHERE name = $2 AND data->>'documentId' = $1",
        [doc.id, server.queueName],
      );
      return rows;
    });
    expect(jobs).toHaveLength(1);
    const data = jobs[0]?.data ?? {};
    expect(Object.keys(data).sort()).toEqual([
      'documentId',
      'ingestionJobId',
      'userId',
      'versionId',
    ]);
    expect(data.versionId).toBe(doc.versions[0]?.id);
    expect(JSON.stringify(data)).not.toContain('secret-plans');
  });

  it.each([
    ['an ODT renamed to .docx', 'lease.docx', fixture('lease.odt'), 415, 'unsupported_type'],
    [
      'a PNG renamed to .pdf',
      'scan.pdf',
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
      415,
      'unsupported_type',
    ],
    ['an empty file', 'empty.txt', Buffer.alloc(0), 422, 'empty_file'],
    ['Latin-1 text', 'old.txt', Buffer.from('caf\xe9 au lait', 'latin1'), 422, 'text_not_utf8'],
  ])('rejects %s with a message the UI can show', async (_label, name, bytes, status, code) => {
    const { cookie } = await loggedInUser(server);
    const res = await upload(server, cookie, name, bytes);
    expect(res.status).toBe(status);
    expect(errorOf(res.body).code).toBe(code);
    expect(errorOf(res.body).error.length).toBeGreaterThan(10);
    const list = (await server.request('/documents', { cookie })).body as DocumentListResponse;
    expect(list.documents).toEqual([]);
  });

  it('asks for a file when there is none', async () => {
    const { cookie } = await loggedInUser(server);
    const empty = await server.request('/documents', {
      method: 'POST',
      cookie,
      form: new FormData(),
    });
    expect(empty.status).toBe(400);
    expect(errorOf(empty.body).code).toBe('no_file');
    const json = await server.request('/documents', { method: 'POST', cookie, body: {} });
    expect(errorOf(json.body).code).toBe('no_file');
  });

  it('rejects two files in one request', async () => {
    const { cookie } = await loggedInUser(server);
    const data = form('a.txt', fixture('lease.txt'));
    data.append('file', new Blob([new Uint8Array(fixture('lease.txt'))]), 'b.txt');
    const res = await server.request('/documents', { method: 'POST', cookie, form: data });
    expect(res.status).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_upload');
  });

  it('rejects a title over the limit', async () => {
    const { cookie } = await loggedInUser(server);
    const res = await upload(server, cookie, 'a.txt', fixture('lease.txt'), {
      title: 'x'.repeat(201),
    });
    expect(res.status).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_title');
  });

  it('needs a session and a same-origin request', async () => {
    const noSession = await server.request('/documents', {
      method: 'POST',
      form: form('a.txt', fixture('lease.txt')),
    });
    expect(noSession.status).toBe(401);
    const { cookie } = await loggedInUser(server);
    const crossSite = await server.request('/documents', {
      method: 'POST',
      cookie,
      origin: 'https://evil.example',
      form: form('a.txt', fixture('lease.txt')),
    });
    expect(crossSite.status).toBe(403);
  });
});

describe('upload limits', () => {
  let limited: TestServer;

  beforeAll(async () => {
    limited = await startTestServer({
      MAX_FILE_SIZE_MB: '1',
      USER_STORAGE_LIMIT_MB: '1',
      USER_MAX_DOCUMENTS: '2',
      UPLOADS_PER_HOUR: '3',
    });
  });

  afterAll(async () => {
    await limited.close();
  });

  // Valid UTF-8 text of a given size.
  const textOf = (bytes: number) => Buffer.alloc(bytes, 'a');

  it('rejects a file over the per-file limit', async () => {
    const { cookie } = await loggedInUser(limited);
    const res = await upload(limited, cookie, 'big.txt', textOf(1024 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(errorOf(res.body)).toEqual({
      code: 'file_too_large',
      error: 'That file is larger than 1 MB. Try a smaller file, or split it into parts.',
    });
  });

  it('rejects a file that would pass the per-user storage limit, and stores nothing', async () => {
    const { cookie } = await loggedInUser(limited);
    await uploadOk(limited, cookie, 'first.txt', textOf(600 * 1024));
    const res = await upload(limited, cookie, 'second.txt', textOf(600 * 1024));
    expect(res.status).toBe(403);
    expect(errorOf(res.body)).toEqual({
      code: 'storage_quota',
      error:
        'This file would take you past your 1 MB storage limit (0.6 MB used). Delete a document to make room.',
    });
    const list = (await limited.request('/documents', { cookie })).body as DocumentListResponse;
    expect(list.documents.map((d) => d.title)).toEqual(['first']);
  });

  it('rejects a document over the per-user document limit', async () => {
    const { cookie } = await loggedInUser(limited);
    await uploadOk(limited, cookie, 'a.txt', textOf(10));
    await uploadOk(limited, cookie, 'b.txt', textOf(10));
    const res = await upload(limited, cookie, 'c.txt', textOf(10));
    expect(res.status).toBe(403);
    expect(errorOf(res.body).code).toBe('document_quota');
  });

  it('rate-limits uploads per user, before reading the file', async () => {
    const { cookie } = await loggedInUser(limited);
    for (let i = 0; i < 3; i++) {
      await upload(limited, cookie, 'x.txt', Buffer.alloc(0));
    }
    const res = await upload(limited, cookie, 'x.txt', textOf(10));
    expect(res.status).toBe(429);
    expect(errorOf(res.body).code).toBe('rate_limited');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another user is not affected.
    const other = await loggedInUser(limited);
    expect((await upload(limited, other.cookie, 'x.txt', textOf(10))).status).toBe(201);
  });

  it('pauses uploads when the database reaches the global storage cap', async () => {
    // The test database is already larger than 1 MB.
    const full = await startTestServer({ GLOBAL_STORAGE_CAP_MB: '1' });
    try {
      const { cookie } = await loggedInUser(full);
      const res = await upload(full, cookie, 'a.txt', textOf(10));
      expect(res.status).toBe(503);
      expect(errorOf(res.body).code).toBe('global_storage_full');
    } finally {
      await full.close();
    }
  });
});

describe('reading documents', () => {
  it('lists documents with their versions, and gets one by id', async () => {
    const { cookie } = await loggedInUser(server);
    const first = await uploadOk(server, cookie, 'one.txt', fixture('lease.txt'));
    const second = await uploadOk(server, cookie, 'two.pdf', fixture('lease.pdf'));

    const list = (await server.request('/documents', { cookie })).body as DocumentListResponse;
    expect(list.documents.map((d) => d.id)).toEqual([second.id, first.id]);
    expect(list.documents[0]?.versions).toHaveLength(1);

    const one = await server.request(`/documents/${first.id}`, { cookie });
    expect(one.status).toBe(200);
    expect((one.body as DocumentResponse).document.id).toBe(first.id);
  });

  it('reports ingestion status for the newest version', async () => {
    const { cookie } = await loggedInUser(server);
    const doc = await uploadOk(server, cookie, 'one.txt', fixture('lease.txt'));
    const res = await server.request(`/documents/${doc.id}/status`, { cookie });
    expect(res.status).toBe(200);
    const status = res.body as DocumentStatusResponse;
    expect(status).toMatchObject({
      documentId: doc.id,
      versionId: doc.versions[0]?.id,
      versionNumber: 1,
      pagesDone: 0,
      pagesTotal: null,
    });
    // No worker runs on this server's queue yet.
    expect(status).toMatchObject({ status: 'queued', stage: 'queued' });
  });

  it('streams the original file with download and no-cache headers', async () => {
    const { cookie } = await loggedInUser(server);
    const bytes = fixture('lease.pdf');
    const doc = await uploadOk(server, cookie, 'Mietvertrag Köln.pdf', bytes);
    const res = await fetch(
      `${server.baseUrl}/documents/${doc.id}/versions/${doc.versions[0]?.id}/file`,
      { headers: { cookie } },
    );
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="Mietvertrag K_ln.pdf"; filename*=UTF-8''Mietvertrag%20K%C3%B6ln.pdf`,
    );
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves text files as UTF-8', async () => {
    const { cookie } = await loggedInUser(server);
    const doc = await uploadOk(server, cookie, 'a.txt', Buffer.from('Miete: 1.200 €'));
    const res = await fetch(
      `${server.baseUrl}/documents/${doc.id}/versions/${doc.versions[0]?.id}/file`,
      { headers: { cookie } },
    );
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Miete: 1.200 €');
  });

  it('returns 404 for malformed and unknown ids', async () => {
    const { cookie } = await loggedInUser(server);
    const unknown = '00000000-0000-4000-8000-000000000000';
    for (const p of [
      '/documents/not-a-uuid',
      `/documents/${unknown}`,
      `/documents/${unknown}/status`,
      `/documents/${unknown}/versions/${unknown}/file`,
      '/documents/x/versions/y/file',
    ]) {
      expect((await server.request(p, { cookie })).status, p).toBe(404);
    }
  });

  it('needs a session for every read', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    for (const p of [
      '/documents',
      `/documents/${unknown}`,
      `/documents/${unknown}/status`,
      `/documents/${unknown}/versions/${unknown}/file`,
      '/usage',
    ]) {
      expect((await server.request(p)).status, p).toBe(401);
    }
  });
});

describe('GET /usage', () => {
  it('reports storage used against the limit', async () => {
    const { cookie } = await loggedInUser(server);
    const before = (await server.request('/usage', { cookie })).body as UsageResponse;
    expect(before).toEqual({
      storage: { usedBytes: 0, limitBytes: 25 * 1024 * 1024 },
      documents: { count: 0, limit: 20 },
      maxFileBytes: 10 * 1024 * 1024,
    });
    await uploadOk(server, cookie, 'a.pdf', fixture('lease.pdf'));
    await uploadOk(server, cookie, 'b.txt', fixture('lease.txt'));
    const after = (await server.request('/usage', { cookie })).body as UsageResponse;
    expect(after.storage.usedBytes).toBe(fixture('lease.pdf').length + fixture('lease.txt').length);
    expect(after.documents.count).toBe(2);
  });
});

describe('isolation', () => {
  it("gives user B nothing of user A's documents through any endpoint", async () => {
    const a = await loggedInUser(server);
    const b = await loggedInUser(server);
    const docA = await uploadOk(server, a.cookie, 'a-private.pdf', fixture('lease.pdf'));
    const docB = await uploadOk(server, b.cookie, 'b.txt', fixture('lease.txt'));
    const versionA = docA.versions[0]?.id ?? '';
    const versionB = docB.versions[0]?.id ?? '';

    const listB = (await server.request('/documents', { cookie: b.cookie }))
      .body as DocumentListResponse;
    expect(listB.documents.map((d) => d.id)).toEqual([docB.id]);

    for (const p of [
      `/documents/${docA.id}`,
      `/documents/${docA.id}/status`,
      `/documents/${docA.id}/versions/${versionA}/file`,
      // Mixed ids: A's document with B's version, and the reverse.
      `/documents/${docA.id}/versions/${versionB}/file`,
      `/documents/${docB.id}/versions/${versionA}/file`,
    ]) {
      const res = await server.request(p, { cookie: b.cookie });
      expect(res.status, p).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('a-private');
    }

    const usageB = (await server.request('/usage', { cookie: b.cookie })).body as UsageResponse;
    expect(usageB.storage.usedBytes).toBe(fixture('lease.txt').length);
    expect(usageB.documents.count).toBe(1);

    // A still sees their own document.
    expect((await server.request(`/documents/${docA.id}`, { cookie: a.cookie })).status).toBe(200);
  });
});

describe('ingestion worker', () => {
  it('moves an uploaded document from queued to ready', async () => {
    // A server of its own, so the worker doesn't first work through the
    // uploads of the tests above.
    const fresh = await startTestServer();
    const worker = await startWorker({
      config: fresh.config,
      logger: silentLogger,
      db: fresh.db,
      queue: fresh.queue,
    });
    try {
      const { cookie } = await loggedInUser(fresh);
      const doc = await uploadOk(fresh, cookie, 'a.txt', fixture('lease.txt'));
      let status: DocumentStatusResponse | null = null;
      for (let i = 0; i < 40 && status?.status !== 'ready'; i++) {
        await sleep(100);
        status = (await fresh.request(`/documents/${doc.id}/status`, { cookie }))
          .body as DocumentStatusResponse;
      }
      expect(status).toMatchObject({ status: 'ready', stage: 'done' });
    } finally {
      await worker.stop();
      await fresh.close();
    }
  });
});

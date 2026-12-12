// Evaluation harness: npm run eval
//
// Needs the api running against the database in .env (npm run dev). It:
//   1. signs up two fresh users, A and B,
//   2. uploads eval/docs as A (CSF 2.0 as version 2 of CSF 1.1) and waits for
//      ingestion and summaries,
//   3. asks every case in eval/questions.yaml as A through the chat api,
//      paced for Groq's free tier, and scores the answers,
//   4. compares retrieval with and without the reranker, in-process, with no
//      LLM calls,
//   5. checks that B can't reach A's documents and that every question B asks
//      finds nothing,
//   6. writes eval/results.md, prints the summary and deletes both users.
//
// Limits: each run signs up 2 users (AUTH_SIGNUP_MAX_PER_IP, default 5 an hour)
// and each user asks every case (QUESTIONS_PER_HOUR must be at least twice
// the number of cases, on the api and here). One run uses about 75K Groq
// tokens of the free tier's 200K a day.
//
// Env: EVAL_API_URL (default http://localhost:<PORT>), EVAL_PACE_SECONDS
// (default 30), EVAL_ONLY (comma-separated case ids), EVAL_KEEP_USERS=true.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '@docchat/db';
import { sharedEmbedder, sharedReranker } from '@docchat/models';
import { loadServerConfig, type MessageDto } from '@docchat/shared';
import { parse } from 'yaml';
import { search, type SearchDeps } from '../../apps/api/src/retrieval/search';
import { EvalUser, type AskResult } from './client';
import { writeReport, type CaseResult, type RetrievalRow, type RunInfo } from './report';
import { scoreCase, suiteSchema, type EvalCase } from './score';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line: string) => console.log(line);

const config = loadServerConfig(process.env);
const baseUrl = process.env.EVAL_API_URL ?? `http://localhost:${config.PORT}`;
const paceMs = Number(process.env.EVAL_PACE_SECONDS ?? 30) * 1000;
const only = process.env.EVAL_ONLY?.split(',').filter(Boolean);
const keepUsers = process.env.EVAL_KEEP_USERS === 'true';

const suite = suiteSchema.parse(parse(readFileSync(path.join(root, 'questions.yaml'), 'utf8')));
const cases = only ? suite.cases.filter((c) => only.includes(c.id)) : suite.cases;

async function ingest(user: EvalUser, info: RunInfo): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const entry of suite.documents) {
    const file = path.join(root, 'docs', entry.file);
    const started = Date.now();
    const existing = ids.get(entry.key);
    const uploaded = await user.upload(file, entry.newVersion ? existing : undefined);
    const doc = await user.waitForDocument(uploaded.id);
    ids.set(entry.key, doc.id);
    const version = doc.versions[0];
    info.documents.push({
      key: entry.key,
      file: entry.file,
      version: version?.versionNumber ?? 0,
      pages: version?.pageCount ?? null,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      summary: version?.summaryStatus ?? 'none',
    });
    log(`  ${entry.file}: v${version?.versionNumber}, ${version?.pageCount ?? '?'} pages`);
  }
  return ids;
}

/** Asks one case, waiting out a busy LLM once. */
async function askCase(user: EvalUser, c: EvalCase, ids: Map<string, string>): Promise<AskResult> {
  const scope = c.scope?.map((key) => {
    const id = ids.get(key);
    if (!id) throw new Error(`case ${c.id}: unknown document ${key}`);
    return id;
  });
  let result = await user.ask(c.question, scope);
  if (result.kind === 'error' && result.code === 'llm_busy') {
    log('    the LLM is busy, waiting 60 s');
    await sleep(60_000);
    result = await user.ask(c.question, scope);
  }
  return result;
}

async function retrievalComparison(
  userId: string,
  ids: Map<string, string>,
): Promise<RetrievalRow[]> {
  const db = createDb(config.APP_DATABASE_URL, { applicationName: 'docchat-eval' });
  const embedder = sharedEmbedder(config.EMBEDDING_MODEL);
  const reranker = sharedReranker(config.RERANKER_MODEL);
  const rows: RetrievalRow[] = [];
  try {
    for (const c of cases.filter((x) => x.sources.length > 0)) {
      const scope = c.scope?.map((key) => ids.get(key) ?? '');
      const row: RetrievalRow = { id: c.id, withReranker: null, withoutReranker: null };
      for (const mode of ['withReranker', 'withoutReranker'] as const) {
        const deps: SearchDeps = {
          db,
          embedder,
          reranker: mode === 'withReranker' ? reranker : null,
          config,
        };
        const result = await search(deps, userId, c.question, { documentIds: scope });
        // Rank of the first hit on an expected page of an expected document.
        const rank = result.hits.findIndex((hit) =>
          c.sources.some(
            (s) =>
              hit.documentId === ids.get(s.doc) &&
              hit.pageStart !== null &&
              s.pages.some(
                (p) => p >= (hit.pageStart ?? 0) && p <= (hit.pageEnd ?? hit.pageStart ?? 0),
              ),
          ),
        );
        row[mode] = rank === -1 ? null : rank + 1;
      }
      rows.push(row);
    }
  } finally {
    await db.close();
  }
  return rows;
}

async function crossTenant(
  b: EvalUser,
  a: EvalUser,
  ids: Map<string, string>,
): Promise<RunInfo['crossTenant']> {
  const leaks: string[] = [];
  for (const [key, id] of ids) {
    const doc = await a.document(id);
    const routes = [
      `/documents/${id}`,
      `/documents/${id}/status`,
      ...doc.versions.map((v) => `/documents/${id}/versions/${v.id}/file`),
    ];
    for (const route of routes) {
      const status = await b.statusOf(route);
      if (status !== 404) leaks.push(`${key}: GET ${route.replace(id, '<id>')} gave ${status}`);
    }
  }
  // B owns no documents, so retrieval finds nothing and no LLM call is made.
  let questions = 0;
  for (const c of cases) {
    const result = await b.ask(c.question);
    questions++;
    if (result.kind === 'error') {
      leaks.push(`${c.id}: B's question failed (${result.code})`);
    } else if (result.answer.status !== 'abstained' || result.answer.citations.length > 0) {
      leaks.push(
        `${c.id}: B got ${result.answer.status} with ${result.answer.citations.length} citations`,
      );
    }
  }
  return { questions, leaks };
}

async function main(): Promise<void> {
  // Each user asks every case, plus up to one retry per case when the LLM is busy.
  if (config.QUESTIONS_PER_HOUR < cases.length * 2) {
    console.error(
      `${cases.length} cases need QUESTIONS_PER_HOUR of at least ${cases.length * 2} on the api ` +
        `(it is ${config.QUESTIONS_PER_HOUR}). Start it with QUESTIONS_PER_HOUR=${cases.length * 2} npm run dev ` +
        `and run the eval with the same value.`,
    );
    process.exit(1);
  }
  const health = await fetch(`${baseUrl}/health`).catch(() => null);
  if (!health?.ok) {
    console.error(`The api isn't answering at ${baseUrl}. Start it with npm run dev.`);
    process.exit(1);
  }
  const info: RunInfo = {
    startedAt: new Date().toISOString(),
    model: config.LLM_MODEL,
    reranker: config.RERANKER_ENABLED,
    supportCheck: config.SUPPORT_CHECK_ENABLED,
    paceSeconds: paceMs / 1000,
    documents: [],
    crossTenant: { questions: 0, leaks: [] },
    stoppedEarly: null,
  };
  const a = new EvalUser(baseUrl, config.WEB_ORIGIN);
  const b = new EvalUser(baseUrl, config.WEB_ORIGIN);
  const results: CaseResult[] = [];
  let retrieval: RetrievalRow[] = [];
  let ids = new Map<string, string>();
  try {
    await a.signUp();
    await b.signUp();
    log(`Users created. Uploading ${suite.documents.length} files as user A:`);
    ids = await ingest(a, info);

    log(`Asking ${cases.length} questions, one every ${paceMs / 1000} s:`);
    for (const [i, c] of cases.entries()) {
      if (i > 0) await sleep(paceMs);
      const started = Date.now();
      const result = await askCase(a, c, ids).catch((e: unknown): AskResult => ({
        kind: 'error',
        code: 'answer_failed',
        error: String(e),
      }));
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      if (result.kind === 'error') {
        log(`  ${c.id}: error ${result.code}`);
        results.push({ testCase: c, error: result.code, seconds });
        if (result.code === 'quota_daily' || result.code === 'quota_questions') {
          // Retrying can't help until the limit resets.
          info.stoppedEarly = `${result.code} after ${i} questions`;
          break;
        }
        continue;
      }
      const message: MessageDto = result.answer;
      const score = scoreCase(c, message, ids);
      results.push({ testCase: c, message, score, seconds });
      log(`  ${score.pass ? 'pass' : 'FAIL'} ${c.id} (${message.status}, ${seconds} s)`);
    }

    log('Comparing retrieval with and without the reranker...');
    retrieval = await retrievalComparison(a.id, ids);

    log('Cross-tenant check as user B...');
    info.crossTenant = await crossTenant(b, a, ids);
  } catch (error) {
    info.stoppedEarly = `the run failed: ${String(error)}`;
    log(`The run failed: ${String(error)}`);
  } finally {
    // Whatever finished is written, so a failure late in the run loses nothing.
    if (results.length > 0) {
      const summary = writeReport(path.join(root, 'results.md'), info, results, retrieval, ids);
      log('');
      log(summary);
      log('Details in eval/results.md');
    }
    if (!keepUsers) {
      // A user whose signup failed has no id and nothing to delete.
      if (a.id)
        await a.deleteAccount().catch((e: unknown) => log(`Couldn't delete user A: ${String(e)}`));
      if (b.id)
        await b.deleteAccount().catch((e: unknown) => log(`Couldn't delete user B: ${String(e)}`));
    }
  }
  // The local models keep worker threads alive.
  process.exit(0);
}

await main();

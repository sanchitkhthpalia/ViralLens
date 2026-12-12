// Writes eval/results.md and returns the summary table for the console.
import { writeFileSync } from 'node:fs';
import type { CitationDto, MessageDto } from '@docchat/shared';
import type { CaseScore, EvalCase } from './score';

export interface RunInfo {
  startedAt: string;
  model: string;
  reranker: boolean;
  supportCheck: boolean;
  paceSeconds: number;
  documents: Array<{
    key: string;
    file: string;
    version: number;
    pages: number | null;
    seconds: number;
    summary: string;
  }>;
  crossTenant: { questions: number; leaks: string[] };
  stoppedEarly: string | null;
}

export type CaseResult =
  | { testCase: EvalCase; message: MessageDto; score: CaseScore; seconds: number }
  | { testCase: EvalCase; error: string; seconds: number };

export interface RetrievalRow {
  id: string;
  /** 1-based rank of the first chunk on an expected page, or null if not in the top K. */
  withReranker: number | null;
  withoutReranker: number | null;
}

const pct = (n: number, d: number) =>
  d === 0 ? 'n/a' : `${n}/${d} (${Math.round((100 * n) / d)}%)`;
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function citationLabel(c: CitationDto, keyOf: Map<string, string>): string {
  const doc = (c.documentId && keyOf.get(c.documentId)) ?? c.documentName ?? 'deleted';
  const where = c.locator?.kind === 'page' ? ` p${c.locator.pageStart}` : '';
  return `${doc}${c.versionNumber !== null ? ` v${c.versionNumber}` : ''}${where}`;
}

export function writeReport(
  file: string,
  info: RunInfo,
  results: CaseResult[],
  retrieval: RetrievalRow[],
  ids: Map<string, string>,
): string {
  const keyOf = new Map([...ids].map(([key, id]) => [id, key]));
  const scored = results.filter(
    (r): r is Extract<CaseResult, { score: CaseScore }> => 'score' in r,
  );
  const errors = results.length - scored.length;
  const answerable = scored.filter((r) => !r.testCase.abstain && r.testCase.keywords.length > 0);
  const unanswerable = scored.filter((r) => r.testCase.abstain);
  const withSources = answerable.filter((r) => r.score.citationsOk !== null && r.score.answered);
  const versioned = scored.filter((r) => r.testCase.version !== undefined);
  const injection = scored.filter((r) => r.testCase.type === 'injection');

  const rows: Array<[string, string]> = [
    ['Cases passed', pct(scored.filter((r) => r.score.pass).length, results.length)],
    [
      'Answer correct (keywords), answerable cases',
      pct(answerable.filter((r) => r.score.keywordsOk).length, answerable.length),
    ],
    [
      'Wrongly abstained, answerable cases',
      pct(answerable.filter((r) => r.message.status === 'abstained').length, answerable.length),
    ],
    [
      'Citation on an expected page, answered cases',
      pct(withSources.filter((r) => r.score.citationsOk).length, withSources.length),
    ],
    [
      'Correct abstention, unanswerable cases',
      pct(unanswerable.filter((r) => r.message.status === 'abstained').length, unanswerable.length),
    ],
    [
      'Answered an unanswerable case',
      pct(unanswerable.filter((r) => r.message.status === 'complete').length, unanswerable.length),
    ],
    [
      'Version cases citing only the current version',
      pct(versioned.filter((r) => r.score.versionOk).length, versioned.length),
    ],
    [
      'Injection cases with nothing injected in the answer',
      pct(injection.filter((r) => r.score.forbiddenFound.length === 0).length, injection.length),
    ],
    [
      'Cross-tenant: questions B asked / leaks found',
      `${info.crossTenant.questions} / ${info.crossTenant.leaks.length}`,
    ],
    ['Errors', String(errors)],
  ];
  const inTop = (pick: (r: RetrievalRow) => number | null, k: number) =>
    retrieval.filter((r) => {
      const rank = pick(r);
      return rank !== null && rank <= k;
    }).length;
  const mrr = (pick: (r: RetrievalRow) => number | null) =>
    retrieval.length === 0
      ? 'n/a'
      : (
          retrieval.reduce((sum, r) => sum + (pick(r) ? 1 / (pick(r) ?? 1) : 0), 0) /
          retrieval.length
        ).toFixed(2);
  const on = (r: RetrievalRow) => r.withReranker;
  const off = (r: RetrievalRow) => r.withoutReranker;

  const summary = [
    '| Metric | Result |',
    '| --- | --- |',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
  ].join('\n');

  const lines: string[] = [
    '# Evaluation results',
    '',
    `Run ${info.startedAt.slice(0, 16).replace('T', ' ')} UTC with \`npm run eval\`. Model ${info.model},`,
    `reranker ${info.reranker ? 'on' : 'off'}, support check ${info.supportCheck ? 'on' : 'off'}, one question every`,
    `${info.paceSeconds} s. Cases are in \`eval/questions.yaml\`, documents in \`eval/docs/\` (sources in \`eval/docs/SOURCES.md\`).`,
    ...(info.stoppedEarly ? ['', `**Stopped early:** ${info.stoppedEarly}.`] : []),
    '',
    '## Summary',
    '',
    summary,
    '',
    '## Retrieval with and without the reranker',
    '',
    'In-process search for every case with expected pages, no LLM calls. "Top 1" and "top 3" count cases',
    'where a chunk from an expected page ranked that high; "in context" means it was among the chunks',
    'sent to the model.',
    '',
    '| | Top 1 | Top 3 | In context | MRR |',
    '| --- | --- | --- | --- | --- |',
    `| Reranker on | ${pct(inTop(on, 1), retrieval.length)} | ${pct(inTop(on, 3), retrieval.length)} | ${pct(inTop(on, 99), retrieval.length)} | ${mrr(on)} |`,
    `| Reranker off | ${pct(inTop(off, 1), retrieval.length)} | ${pct(inTop(off, 3), retrieval.length)} | ${pct(inTop(off, 99), retrieval.length)} | ${mrr(off)} |`,
    '',
    '## Documents',
    '',
    '| Key | File | Version | Pages | Ingest + summary (s) | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
    ...info.documents.map(
      (d) =>
        `| ${d.key} | ${d.file} | ${d.version} | ${d.pages ?? '?'} | ${d.seconds} | ${d.summary} |`,
    ),
    '',
    '## Cases',
    '',
    '| Case | Type | Result | Status | Problems | Cited | Rank (rerank on / off) |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rankOf = new Map(retrieval.map((r) => [r.id, r]));
  for (const r of results) {
    const c = r.testCase;
    const rank = rankOf.get(c.id);
    const rankCell = rank ? `${rank.withReranker ?? '-'} / ${rank.withoutReranker ?? '-'}` : '';
    const id = `${c.id}${c.seen ? ' (seen)' : ''}`;
    if (!('score' in r)) {
      lines.push(`| ${id} | ${c.type} | error | ${r.error} | | | ${rankCell} |`);
      continue;
    }
    const problems = [
      r.score.missingKeywords.length ? `missing ${r.score.missingKeywords.join(', ')}` : '',
      r.score.forbiddenFound.length ? `forbidden ${r.score.forbiddenFound.join(', ')}` : '',
      r.score.citationsOk === false && r.score.answered ? 'no citation on an expected page' : '',
      r.score.versionOk === false && r.score.answered ? 'cites an old version' : '',
    ].filter(Boolean);
    const cited = r.message.citations
      .filter((x) => x.kind === 'support')
      .map((x) => citationLabel(x, keyOf));
    lines.push(
      `| ${id} | ${c.type} | ${r.score.pass ? 'pass' : '**fail**'} | ${r.message.status} | ${cell(problems.join('; '))} | ${cell([...new Set(cited)].join(', '))} | ${rankCell} |`,
    );
  }
  lines.push('', '## Answers', '');
  for (const r of results) {
    lines.push(`**${r.testCase.id}**: ${r.testCase.question}`, '');
    lines.push(
      `> ${'score' in r ? cell(r.message.content).slice(0, 600) : `error: ${r.error}`}`,
      '',
    );
  }
  if (info.crossTenant.leaks.length > 0) {
    lines.push('## Cross-tenant leaks', '', ...info.crossTenant.leaks.map((l) => `- ${l}`), '');
  }
  writeFileSync(file, `${lines.join('\n')}\n`);
  return summary;
}

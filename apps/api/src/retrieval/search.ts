import { retrieval, type Db } from '@docchat/db';

type RetrievedChunk = retrieval.RetrievedChunk;
import { passageText, type Embedder, type Reranker } from '@docchat/models';
import type { ServerConfig } from '@docchat/shared';

export interface SearchDeps {
  db: Db;
  embedder: Embedder;
  /** null when RERANKER_ENABLED=false: results keep the fused order. */
  reranker: Reranker | null;
  config: Pick<
    ServerConfig,
    | 'RETRIEVAL_CANDIDATES'
    | 'RETRIEVAL_TOP_K'
    | 'RETRIEVAL_MIN_RERANK_SCORE'
    | 'RETRIEVAL_MIN_SIMILARITY'
  >;
}

export interface SearchOptions {
  /** Search only these documents. */
  documentIds?: readonly string[] | undefined;
}

export interface SearchHit extends RetrievedChunk {
  /** Reciprocal Rank Fusion score of the vector and keyword ranks. */
  fusedScore: number;
  /** The reranker's probability that the chunk answers the query, or null when it is off. */
  rerankScore: number | null;
  /** The score the threshold applies to: rerankScore, or similarity without the reranker. */
  relevance: number;
}

export interface SearchResult {
  /** Best first, at most RETRIEVAL_TOP_K. */
  hits: SearchHit[];
  /** Which score `relevance` and `threshold` are. */
  scoreKind: 'rerank' | 'similarity';
  threshold: number;
  /** The best hit's relevance, or null with no hits. */
  topRelevance: number | null;
  /** False when nothing scored at or above the threshold: the answer should abstain. */
  confident: boolean;
  timings: { embedMs: number; dbMs: number; rerankMs: number };
}

/** The usual constant from the RRF paper (Cormack et al., 2009). */
export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion: each list adds 1 / (RRF_K + rank) for every id it
 * ranks. Ranks only, no scores, so a cosine similarity and a ts_rank never
 * need to share a scale. Ties keep first-seen order.
 */
export function reciprocalRankFusion(lists: readonly (readonly string[])[]): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + index + 1));
    });
  }
  return new Map([...scores.entries()].sort((a, b) => b[1] - a[1]));
}

/**
 * Hybrid search over the user's current document versions: vector and
 * keyword candidates in one withUser transaction, fused with RRF, then
 * reranked outside the transaction. The models are local, so no text
 * leaves the server here.
 */
export async function search(
  deps: SearchDeps,
  userId: string,
  query: string,
  options: SearchOptions = {},
): Promise<SearchResult> {
  const { config } = deps;
  const t0 = Date.now();
  const embedding = await deps.embedder.embedQuery(query);
  const t1 = Date.now();

  const candidates = await deps.db.withUser(userId, async (tx) => {
    const found = await retrieval.findCandidates(tx, {
      embedding,
      text: query,
      limit: config.RETRIEVAL_CANDIDATES,
      documentIds: options.documentIds,
    });
    const fused = reciprocalRankFusion([found.vector, found.keyword]);
    const ids = [...fused.keys()].slice(0, config.RETRIEVAL_CANDIDATES);
    const chunks = await retrieval.loadChunks(tx, ids, embedding);
    const byId = new Map(chunks.map((c) => [c.chunkId, c]));
    return ids.flatMap((id) => {
      const chunk = byId.get(id);
      return chunk ? [{ ...chunk, fusedScore: fused.get(id) ?? 0 }] : [];
    });
  });
  const t2 = Date.now();

  let hits: SearchHit[];
  if (deps.reranker) {
    const scores = await deps.reranker.score(query, candidates.map(passageText));
    hits = candidates
      .map((c, i) => ({ ...c, rerankScore: scores[i] ?? 0, relevance: scores[i] ?? 0 }))
      .sort((a, b) => b.relevance - a.relevance || b.fusedScore - a.fusedScore);
  } else {
    hits = candidates.map((c) => ({ ...c, rerankScore: null, relevance: c.similarity }));
  }
  const t3 = Date.now();
  hits = hits.slice(0, config.RETRIEVAL_TOP_K);

  const scoreKind = deps.reranker ? 'rerank' : 'similarity';
  const threshold =
    scoreKind === 'rerank' ? config.RETRIEVAL_MIN_RERANK_SCORE : config.RETRIEVAL_MIN_SIMILARITY;
  // Without the reranker the list is in fused order, so the best score is
  // not necessarily first.
  const topRelevance = hits.length > 0 ? Math.max(...hits.map((h) => h.relevance)) : null;
  return {
    hits,
    scoreKind,
    threshold,
    topRelevance,
    confident: topRelevance !== null && topRelevance >= threshold,
    timings: { embedMs: t1 - t0, dbMs: t2 - t1, rerankMs: t3 - t2 },
  };
}

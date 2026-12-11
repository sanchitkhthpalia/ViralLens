# DocChat

Upload your own documents (PDF, DOCX, TXT) and ask questions in plain language. Answers come only
from your documents, and every claim cites a passage you can check. If the evidence is weak, it says
it couldn't find the answer instead of guessing.

Work in progress. See `docs/PROMPTS.md` for the build phases.

## Run locally

Requirements: Docker and Node 22.12 or later.

```sh
docker compose up --build
```

This starts Postgres (with pgvector), a separate test database, the migrations, the api, the
ingestion worker and the web app. No `.env` is needed for a local run. Open http://localhost:3000.

For development with hot reload:

```sh
cp .env.example .env          # then fill in GROQ_API_KEY and SESSION_SECRET
npm install
npm run models:download      # embedding and reranker weights, about 56 MB, into .models/
docker compose up -d postgres postgres-test
npm run db:migrate
npm run dev                   # api on :4000, worker, web on :3000
```

| Command              | What it does                                 |
| -------------------- | -------------------------------------------- |
| `npm run typecheck`  | TypeScript checks in every workspace         |
| `npm test`           | Vitest; needs the `postgres-test` service    |
| `npm run lint`       | ESLint and Prettier                          |
| `npm run db:migrate` | Applies database migrations                  |
| `npm run eval`       | Evaluation harness, writes `eval/results.md` |

Every variable, limit and feature flag is listed with a placeholder in `.env.example`.

## What leaves the server

Embeddings, reranking and OCR run locally. The only data sent to the LLM provider (Groq) is:

1. the user's question,
2. the retrieved chunks,
3. up to 3 recent conversation turns, only when the question needs rewriting,
4. a capped excerpt per document, for its summary.

Nothing else. This list is updated before anything new is sent.

Provider notes:

- The Gemini free tier is not used for document content, because Google uses free-tier data to
  improve its products.
- "Delete means gone" covers our database and files. It cannot cover database backups kept by the
  host (Neon) or data already sent to the LLM provider (Groq).

## How documents are read

- **PDF:** text and positions come from pdfjs-dist. Each chunk keeps a map from character offsets
  to boxes on the page, so a quote can be highlighted. Running headers, footers and page numbers
  are dropped. Tables are detected from column alignment and stored as markdown, one chunk per
  group of rows, with the header row repeated in each.
- **Scanned pages:** a page with almost no text layer is read with tesseract.js, locally
  (`OCR_ENABLED`, `OCR_DPI`, `OCR_MAX_PAGES`).
- **DOCX:** mammoth, with headings, lists and tables kept. Citations point to a section and
  paragraph.
- **TXT:** markdown-style headings, ALL CAPS headings and pipe tables are recognized.
- **Chunks** follow headings, never split a sentence, and carry about 60 tokens of overlap. They
  target about 400 tokens and never exceed 480, so each fits the embedding model's 512-token
  window.

## How search works

- **Embeddings** come from bge-small-en-v1.5 (384 dimensions, int8), run locally with
  transformers.js. The weights are downloaded when the Docker image is built; at runtime the app
  refuses to download anything. Each chunk is embedded with its heading path in front.
- **Two searches** run in one transaction over current versions only: pgvector cosine search and
  Postgres full-text search. Keyword search ORs the words of the question, so exact codes, numbers
  and names are found even when the rest of the question doesn't match. The two lists are merged
  with Reciprocal Rank Fusion.
- **Reranking:** a local cross-encoder (ms-marco-MiniLM-L-6-v2, int8) reads the question with each
  of the best 30 chunks and keeps the best 8. `RERANKER_ENABLED=false` skips it and keeps the fused
  order.
- **Abstaining:** if the best chunk scores below the threshold, the answer says it couldn't find
  this in your documents, without calling the LLM. The reranker's score and the embedding's cosine
  similarity are on different scales, so each has its own threshold (`RETRIEVAL_MIN_RERANK_SCORE`,
  `RETRIEVAL_MIN_SIMILARITY`). On the test documents, off-topic questions scored at most 1.7e-5 and
  0.52, answerable ones at least 4.9e-4 and 0.55. The thresholds only stop clearly off-topic
  questions; a question about the right topic that the documents don't answer is caught later, when
  the answer's quotes are checked.

## Memory

The free host has 512 MB, and the worker runs inside the api process there. Measured in the
worker image under a 512 MB limit, as the container's peak memory (what the limit counts):

| Work                                                        | Peak   | Time |
| ----------------------------------------------------------- | ------ | ---- |
| A search: embed the question, rerank 30 chunks              | 295 MB | 2 s  |
| 154-page text PDF: parse, chunk, embed 660 chunks           | 309 MB | 70 s |
| same, with the reranker already loaded                      | 371 MB | 67 s |
| 31-page PDF, 30 scanned pages (OCR at 150 DPI), embed       | 344 MB | 13 s |
| same, with the embedder already loaded                      | 408 MB | 10 s |
| same, with the embedder and reranker already loaded (worst) | 449 MB | 11 s |

What keeps it there:

- Models load on first use and stay loaded, once per process.
- OCR and the models are never in memory together. Embedding starts after OCR has stopped, and if
  the models are already loaded from earlier work, OCR first waits for model calls in progress,
  unloads the models, and holds new model calls until it has finished.
- onnxruntime's memory arena is off, so memory used by one batch is returned after it. Batches are
  small (2 chunks to embed, 4 to rerank): attention memory grows with the square of the input
  length.
- The images use jemalloc instead of glibc malloc, which returns freed memory to the system. With
  glibc the same embedding runs used 333 MB instead of 203 MB.

Re-run with `npx tsx apps/worker/scripts/measure-memory.ts <file>` or `--search`; see the script
for options.

### Known limitations

- OCR is English only. Tables on scanned pages come out as plain lines of text more often than as
  tables, and their quality depends on the scan.
- Tables are found from text alignment. A table without clear column gaps reads as paragraphs, and
  a table cell that wraps onto several lines is joined back by a heuristic that can merge two short
  rows.
- Two-column layouts are handled by a heuristic. Complex layouts (sidebars, text boxes, rotated
  text) may come out in the wrong order.
- DOCX citations use section and paragraph, not pages, because a DOCX has no fixed pages.
- Images and charts are not read, except whole scanned pages.

## Repo layout

```
apps/web         Next.js App Router + Tailwind
apps/api         Express api
apps/worker      ingestion worker (also runs inside the api with RUN_WORKER_IN_API=true)
packages/db      migrations, Row-Level Security, user-scoped data access
packages/shared  zod schemas, env config, shared types
packages/models  local embedding and reranker models (transformers.js)
eval/            evaluation harness and test documents
```

## AI setup

This project is built with Claude Code. `CLAUDE.md` holds the rules it follows,
`docs/PROMPTS.md` the prompts for each phase, and `docs/AI_NOTES.md` the mistakes it made and how
they were caught.

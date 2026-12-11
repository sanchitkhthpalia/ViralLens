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

Peak memory of one ingestion, measured in the worker image under a 512 MB limit:

| Document                               | Peak RSS | Time  |
| -------------------------------------- | -------- | ----- |
| 154-page text PDF                      | 141 MB   | 0.8 s |
| 2-page PDF, 1 scanned page             | 323 MB   | 1.0 s |
| 31-page PDF, 30 scanned pages, 150 DPI | 380 MB   | 9 s   |
| same, 200 DPI                          | 430 MB   | 13 s  |

Re-run with `npx tsx apps/worker/scripts/measure-memory.ts <file>`.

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
eval/            evaluation harness and test documents
```

## AI setup

This project is built with Claude Code. `CLAUDE.md` holds the rules it follows,
`docs/PROMPTS.md` the prompts for each phase, and `docs/AI_NOTES.md` the mistakes it made and how
they were caught.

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

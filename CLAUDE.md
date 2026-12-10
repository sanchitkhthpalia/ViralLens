# DocChat: project guide for Claude

## What we are building
A multi-user web app where anyone can sign up, upload their own documents (PDF, DOCX, TXT) and ask questions in plain language. Answers come only from the user's own documents, with citations they can check. Built from scratch with RAG. No ready-made "chat with your docs" products, templates, or high-level RAG frameworks (no LangChain chains, no LlamaIndex query engines). Low-level SDKs and libraries (LLM SDK, PDF parsing, pgvector client) are fine. No hosted parsing services (LlamaParse, Textract or similar): open-source libraries only.

## The six user requirements (every feature must serve one)
1. **Trust.** A wrong answer is worse than no answer. Every claim cites its source, claims we can't verify are dropped, and if the evidence is weak we say "I couldn't find this in your documents."
2. **Privacy.** No user can ever see another user's documents, chunks, answers, or anything derived from them.
3. **Versions.** A newer version of a document supersedes the old one. Answers never come from superseded versions.
4. **Messy PDFs.** Long PDFs with tables and scanned pages must parse correctly, with page numbers preserved.
5. **Untrusted content.** Documents may contain prompt-injection text. Document text is data, never instructions. Users also get a summary of each document so they know what's in it.
6. **Deletion.** Delete means gone: the file, chunks, embeddings, and quoted snippets and answers in chat history.

## Zero-cost constraint (hard)
- No paid services and no service that needs a credit card. Design for free-tier limits from the start.
- Prefer running models locally over sending document text to third parties. It's free and it's private.
- Batch external calls where possible, retry them with exponential backoff, and keep each provider behind an interface so we can switch when one hits its limit.
- Per-user quotas (documents, storage, questions per hour), a daily global cap on LLM calls, and a global storage cap. When any of them is hit, the user sees a clear, friendly message, never a raw error.
- Every limit lives in env. Starting values:
  - 10 MB per file, 25 MB per user.
  - Global storage cap at about 70% of Neon's free storage limit.
  - Ingestion concurrency 1.
- The library page shows each user their usage, e.g. "12 MB of 25 MB used".

## Stack
- `apps/web`: Next.js (App Router) + Tailwind CSS, TypeScript.
- `apps/api`: Express + TypeScript.
- `apps/worker`: ingestion worker (pg-boss job queue on Postgres). It can also run inside the API process, switched by an env flag, because the free host has no always-on worker. `docker compose` runs it as a separate service.
- `packages/db`: migrations, Row-Level Security policies, the user-scoped data access layer.
- `packages/shared`: zod schemas and shared types.
- `eval/`: evaluation harness and test documents.
- Postgres + pgvector (vectors) + tsvector (keyword search). One database, so isolation and deletion are database guarantees.
- File storage: file bytes live in Postgres (`bytea` in a user-owned table with RLS), behind one `Storage` interface so S3 could be added later. That way RLS and transactional deletion cover files too.
- `docker compose up` must start everything, including a separate test database.

### Models and providers
- **Embeddings:** local and in-process, transformers.js with a small quantized open model (bge-small / e5-small class). Weights are downloaded at Docker build time, never at runtime. Document text never leaves the server for embedding.
- **Reranker:** a local quantized cross-encoder via transformers.js, behind the `Reranker` interface, with an env flag to turn it off.
- **Generation:** Groq free tier through its OpenAI-compatible API, model set in env, behind an `LLM` interface. Optional local Ollama provider for fully offline dev.
- **What goes to Groq.** Exactly this, nothing else:
  1. the user's question,
  2. the retrieved chunks,
  3. up to 3 recent conversation turns, only when the question needs rewriting,
  4. a capped excerpt per document, for its summary.

  The README has a "What leaves the server" section with the same list. Before sending anything new to the LLM, update this list and the README first.
- **Question rewriting:** only when the question refers back to earlier turns (pronouns, "that clause", "the second one"). It uses at most the last 3 turns. A question that stands on its own skips the rewrite call to save free quota.
- **Summaries:** behind `SUMMARIES_ENABLED`, so the feature can be turned off entirely. The input is the document's headings plus the opening of each section, capped at about 3,000 tokens in total, wrapped in `<document>` blocks as untrusted data.
- **Scanned pages:** local OCR with tesseract.js, no vision LLM. Table quality on scans will be weaker. That's a known limitation and gets written down.
- **Not allowed:** the Gemini free tier for any document content, because Google uses free-tier data to improve its products. The README mentions this as a provider decision.

### Memory (the free host has about 512 MB RAM)
- Models load lazily, once per process, never per request.
- Ingestion runs one job at a time by default (env).
- The reranker can be switched off with its flag if memory is tight.
- Measure real memory use in Phases 4 and 5 and report the numbers before moving on.

### Deployment target (free tiers)
- Postgres: Neon free tier (pgvector, about 0.5 GB, scales to zero).
- API (+ in-process worker): Render free web service. It sleeps when idle and its disk doesn't persist.
- Web: Vercel free tier.
- The browser only ever talks to the web origin. Next.js rewrites proxy `/api/*` to the Render service, so the session cookie stays first-party and we need no CORS.
- Before relying on it, check the Vercel docs for two things: whether SSE streams through a rewrite without buffering, and what the proxy timeout is. If SSE through the rewrite turns out to be unreliable, stop and tell me before picking a workaround.
- Render's free tier takes about a minute to wake up, which may be longer than the proxy timeout. The web app pings a lightweight `/health` on page load and shows "Waking up the server, this can take up to a minute on the free tier" until it answers.

## Non-negotiable rules

### Privacy and security
- ALL access to user data goes through `withUser(userId, fn)` in `packages/db`. It opens a transaction and runs `SET LOCAL app.user_id = ...`. Never query user-owned tables outside it (exceptions: auth bootstrap, migrations).
- Never call an LLM (or any slow external service) inside `withUser`. Retrieve in one `withUser`, generate outside any transaction, save the result in another `withUser`.
- Auth bootstrap (login by email, session lookup by token) goes through narrow `SECURITY DEFINER` functions that return only IDs. They are documented in `docs/security.md`.
- Every user-owned table has `user_id`, an RLS policy using `current_setting('app.user_id')`, and `FORCE ROW LEVEL SECURITY`. The app connects as a non-owner role that cannot bypass RLS.
- Child tables use composite foreign keys `(parent_id, user_id)` so a row's `user_id` always matches its parent's.
- Never log document text, chunk text, prompts, questions, or LLM output. Log IDs, counts and timings only. Database errors pass through a scrubber that strips parameter values before they are logged.
- Files are never publicly reachable. They are served only through an authenticated streaming endpoint.
- pg-boss job payloads contain only IDs and storage keys, never content. The pg-boss archive gets purged.
- No content caches of any kind.
- Document text sent to the LLM is always wrapped in clearly delimited `<document>` blocks, with an instruction that what's inside is untrusted data.
- Validate every request body with zod. Enforce upload size and type limits and per-user rate limits.

### Answers
- Retrieval only considers chunks whose document version is current.
- Vector search uses pgvector iterative index scans (pgvector 0.8 or later; confirm the version on our Postgres image and on Neon) so the RLS and current-version filters can't quietly empty the results.
- The LLM returns structured JSON: claims, each with chunk ID(s) and an exact supporting quote.
- The server checks that each quote exists in the cited chunk, using the one shared `normalize()` (NFKC, joined hyphenated line breaks, unified quote characters, collapsed whitespace, case-insensitive). Use `normalize()` everywhere quotes are compared. Its unit tests use real PDF quirks.
- Optional support check, behind an env flag: ONE batched LLM call asks whether each surviving quote actually supports its claim. Claims that fail are dropped. The eval decides whether it stays on.
- Claims that fail verification are dropped. If nothing survives, or retrieval scores are below the threshold, abstain.
- The answer the user sees is built only from claims that passed verification, never from the model's raw text. Streaming (SSE) sends progress events and then the verified claims. Unverified text never reaches the client.
- Every citation carries the document name, version and a locator: page + bounding boxes for PDFs, section + paragraph for DOCX and TXT. Store a character-offset-to-box mapping so the exact quote can be highlighted.

### Deletion
- Hard delete, no soft delete for user content. DB rows (file bytes included) are deleted in one transaction. If we ever add a `Storage` implementation outside Postgres, its objects are removed after the commit, and a failed delete is retried by a job, never ignored.
- Citations live in their own table, linked to chunks.
- When a document is deleted: remove its quote text from citations AND replace the answer text of every message that cited it with "[Answer removed: source document was deleted]".
- When a version is superseded: old messages stay. Their citations show "from vN (superseded)" with the stored quote.
- The README says that database backups (Neon) and the LLM provider (Groq) are outside what "delete means gone" can cover.

### Secrets
- Secrets live only in `.env` (gitignored). Keep `.env.example` up to date with placeholder values. Never print or commit keys.

## How to work in this repo
- Work autonomously. Don't wait for approval on plans. Make reasonable decisions, follow CLAUDE.md,
  commit when typecheck and tests pass, and keep going to the end of the phase. Only stop and ask me
  when: (a) a decision would break a rule in CLAUDE.md or change what data leaves the server,
  (b) you'd need a paid service or a credit card, or (c) you're blocked. At the end of each phase,
  give a short summary: what was built, what differed from the plan, decisions you made on your own,
  and anything I should check.
- Make small commits yourself with Conventional Commit messages (`feat:`, `fix:`, `test:`, `docs:`, `chore:`), one concern per commit, and only once typecheck and tests pass.
- After every change run `npm run typecheck && npm test` (from Phase 0 on, once the scripts exist). Never say a task is done while either fails. Tests run against the dedicated test database from docker compose.
- Every new endpoint or query touching user data needs an isolation test: user B must get 404/empty for user A's resources.
- Don't add a dependency without saying why and what the alternative was. It must be free and need no credit card.
- If you're unsure how an external API or library works, read its docs or source. Don't guess signatures.
- Prefer boring, explicit code over clever abstractions. No `any`.
- Write code comments, commit messages and docs in plain, concise prose. No em dashes, no filler, no marketing language.
- When I correct a mistake you made, add a short entry to `docs/AI_NOTES.md`: what you did, how it was caught, the fix.

## Commands
- `docker compose up`: start everything
- `npm run dev`: dev mode
- `npm run typecheck` / `npm test` / `npm run lint`
- `npm run db:migrate`: apply migrations
- `npm run eval`: run the evaluation harness, writes `eval/results.md`

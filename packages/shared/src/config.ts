import { z } from 'zod';

/**
 * The SESSION_SECRET docker compose uses when no .env exists. Fine for local
 * dev, refused in production.
 */
export const DEV_SESSION_SECRET = 'dev-only-session-secret-not-for-production';

// Env values are strings. An empty value (`GROQ_API_KEY=`) counts as unset.
const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === '' ? undefined : value));

const flag = (defaultValue: boolean) => z.stringbool().default(defaultValue);
const positiveInt = (defaultValue: number) =>
  z.coerce.number().int().positive().default(defaultValue);

export const serverConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

    // The app connects as docchat_app, which cannot bypass RLS. The owner
    // connection (DATABASE_URL) is read only by `npm run db:migrate`, so the
    // api and worker never hold it.
    APP_DATABASE_URL: z.url(),

    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
    SESSION_TTL_DAYS: positiveInt(7),
    // The browser-facing origin. State-changing requests must come from it
    // (CSRF check). Stored as a bare origin, without a trailing slash.
    WEB_ORIGIN: z
      .url()
      .default('http://localhost:3000')
      .transform((value) => new URL(value).origin),
    // Proxies in front of the api (the Next.js rewrite, Render's load
    // balancer). Express takes the client IP from X-Forwarded-For this many
    // hops back, so a client can't spoof it by adding its own entries.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
    RUN_WORKER_IN_API: flag(false),

    LLM_PROVIDER: z.enum(['groq', 'ollama']).default('groq'),
    // Groq shut down the llama-3.x models for free use on 2026-08-16. The
    // gpt-oss models support strict JSON schema output.
    LLM_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
    // gpt-oss reasons before it answers; the reasoning tokens count against
    // the free tier's tokens per minute, so keep it low.
    LLM_REASONING_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
    LLM_MAX_OUTPUT_TOKENS: positiveInt(2000),
    // Most tokens of retrieved chunks sent with one question. The free tier
    // allows 8,000 tokens a minute, prompt and answer together.
    LLM_CONTEXT_TOKENS: positiveInt(3000),
    LLM_TIMEOUT_SECONDS: positiveInt(45),
    // Only needed when an LLM call is made, so the app can start without it.
    GROQ_API_KEY: optionalString,
    OLLAMA_URL: z.url().default('http://localhost:11434'),

    EMBEDDING_MODEL: z.string().min(1).default('Xenova/bge-small-en-v1.5'),
    RERANKER_MODEL: z.string().min(1).default('Xenova/ms-marco-MiniLM-L-6-v2'),

    // Where the model weights are. Docker images set it; local dev defaults
    // to .models/ in the repo root (npm run models:download).
    MODELS_DIR: optionalString,

    RERANKER_ENABLED: flag(true),
    OCR_ENABLED: flag(true),
    SUMMARIES_ENABLED: flag(true),
    SUPPORT_CHECK_ENABLED: flag(false),
    // Keep the files of superseded versions. Off by default: kept files
    // count toward the user's storage quota, and answers come only from the
    // current version anyway.
    VERSION_HISTORY_ENABLED: flag(false),
    INGESTION_CONCURRENCY: positiveInt(1),
    // Longer PDFs are refused with a message: parsing time and storage are
    // limited on the free tier.
    PDF_MAX_PAGES: positiveInt(300),
    // OCR takes seconds per page on a small CPU.
    OCR_MAX_PAGES: positiveInt(30),
    // Scans are rendered at this resolution for OCR. Measured on a 30-page
    // scan: 150 peaks at about 390 MB RSS, 200 at about 430 MB. 200 reads
    // small print better.
    OCR_DPI: positiveInt(150),
    // Chunk sizes in tokens. The defaults keep every chunk inside the 512
    // tokens the bge-small / e5-small embedding models read.
    CHUNK_TARGET_TOKENS: positiveInt(400),
    CHUNK_MAX_TOKENS: positiveInt(480),
    CHUNK_OVERLAP_TOKENS: positiveInt(60),

    // Retrieval. Candidates come from each of vector and keyword search; the
    // reranker scores the best RETRIEVAL_CANDIDATES after fusion, and the
    // best RETRIEVAL_TOP_K go to the answer.
    RETRIEVAL_CANDIDATES: positiveInt(30),
    RETRIEVAL_TOP_K: positiveInt(8),
    // The answer abstains without calling the LLM when the best chunk scores
    // below the threshold. The scores are on different scales, so each has
    // its own: the reranker's probability (0 to 1) when RERANKER_ENABLED,
    // otherwise the embedding's cosine similarity. On the fixtures,
    // off-topic questions scored at most 1.7e-5 / 0.52 and answerable ones
    // at least 4.9e-4 / 0.55. The gate only stops clearly off-topic
    // questions; quote verification handles the rest. Phase 11 tunes both.
    RETRIEVAL_MIN_RERANK_SCORE: z.coerce.number().min(0).max(1).default(0.0001),
    RETRIEVAL_MIN_SIMILARITY: z.coerce.number().min(-1).max(1).default(0.5),

    MAX_FILE_SIZE_MB: positiveInt(10),
    USER_STORAGE_LIMIT_MB: positiveInt(25),
    USER_MAX_DOCUMENTS: positiveInt(20),
    GLOBAL_STORAGE_CAP_MB: positiveInt(700),
    QUESTIONS_PER_HOUR: positiveInt(30),
    UPLOADS_PER_HOUR: positiveInt(30),
    AUTH_LOGIN_MAX_PER_IP: positiveInt(20),
    AUTH_LOGIN_MAX_PER_EMAIL: positiveInt(10),
    AUTH_LOGIN_WINDOW_MINUTES: positiveInt(15),
    AUTH_SIGNUP_MAX_PER_IP: positiveInt(5),
    AUTH_SIGNUP_WINDOW_MINUTES: positiveInt(60),
    // Backstop that doesn't depend on client IPs, which a proxy may not
    // report reliably. Protects free-tier storage from mass signups.
    AUTH_SIGNUP_GLOBAL_MAX_PER_HOUR: positiveInt(100),
    // Every LLM call counts: rewrite, answer and support check. Groq's free
    // tier allows 1,000 requests and 200,000 tokens a day; an answer takes
    // about 5,000 tokens, so tokens run out first, near 40 answers.
    DAILY_LLM_CALL_CAP: positiveInt(100),
  })
  .superRefine((config, ctx) => {
    if (config.NODE_ENV === 'production' && config.SESSION_SECRET === DEV_SESSION_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_SECRET'],
        message: 'the dev default is not allowed in production',
      });
    }
    if (config.NODE_ENV === 'production' && !config.WEB_ORIGIN.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEB_ORIGIN'],
        message: 'must be an https origin in production',
      });
    }
  });

export type ServerConfig = z.infer<typeof serverConfigSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * Parses and validates server env. On failure the error names each bad
 * variable and the rule it broke, never its value, so secrets stay out of logs.
 */
export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const result = serverConfigSchema.safeParse(env);
  if (result.success) {
    return result.data;
  }
  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join('.') || '(root)';
    return `  ${name}: ${issue.message}`;
  });
  throw new ConfigError(`Invalid environment configuration:\n${problems.join('\n')}`);
}

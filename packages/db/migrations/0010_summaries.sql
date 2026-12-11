-- Document summaries and the "addressed to AI" flag.
--
-- A summary is made once per version, after ingestion, from a capped
-- excerpt (headings and the opening of each section). summary_status:
--   none     summaries are off, or the version isn't ready
--   pending  queued
--   waiting  the daily LLM cap was used up; queued again for tomorrow
--   done     summary, topics, type and questions are filled in
--   failed   the model's reply was unusable; the document works without it
--
-- mentions_ai is set at ingestion when a chunk reads like instructions to an
-- AI system ("ignore previous instructions", "you are an AI ..."). It only
-- warns the user; such text is treated as data either way.
ALTER TABLE document_versions
  ADD COLUMN topics text[] NOT NULL DEFAULT '{}',
  ADD COLUMN document_type text,
  ADD COLUMN suggested_questions text[] NOT NULL DEFAULT '{}',
  ADD COLUMN summary_status text NOT NULL DEFAULT 'none'
    CHECK (summary_status IN ('none', 'pending', 'waiting', 'done', 'failed')),
  ADD COLUMN mentions_ai boolean NOT NULL DEFAULT false;

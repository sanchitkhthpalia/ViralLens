-- Structured answers.
--
-- messages.claims holds an answer's verified claims, each with the ordinals
-- of the citations that support it, so the UI can show which source backs
-- which sentence. It is built from verified claims only, never from the
-- model's raw output. Deleting a cited document clears it (Phase 8).
--
-- citations.uploaded_at is when the cited version was uploaded, copied like
-- the document name and version number so an old answer keeps it.

ALTER TABLE messages ADD COLUMN claims jsonb;
ALTER TABLE citations ADD COLUMN uploaded_at timestamptz;

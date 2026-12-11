-- Versions.
--
-- A file uploaded as a separate document can later be made a new version of
-- an existing one. That moves its version row to the other document. Chunks
-- carry document_id too, so their key to the version now follows it with
-- ON UPDATE CASCADE.
ALTER TABLE chunks
  DROP CONSTRAINT chunks_version_id_document_id_user_id_fkey,
  ADD CONSTRAINT chunks_version_id_document_id_user_id_fkey
    FOREIGN KEY (version_id, document_id, user_id)
    REFERENCES document_versions (id, document_id, user_id)
    ON DELETE CASCADE ON UPDATE CASCADE;

-- A likely earlier version of the same document, found by file name and
-- title on upload and by content after ingestion. The user decides: make
-- the upload a new version of it, or keep it separate. Keeping it separate
-- sets suggestion_dismissed, so ingestion doesn't suggest it again.
-- suggestion_reasons holds codes only: 'filename', 'title', 'content'.
ALTER TABLE documents
  ADD COLUMN suggested_parent_id uuid,
  ADD COLUMN suggestion_reasons text[] NOT NULL DEFAULT '{}',
  ADD COLUMN suggestion_dismissed boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT documents_suggested_parent_fkey
    FOREIGN KEY (suggested_parent_id, user_id)
    REFERENCES documents (id, user_id) ON DELETE SET NULL (suggested_parent_id),
  ADD CONSTRAINT documents_suggestion_not_self CHECK (suggested_parent_id <> id);
CREATE INDEX documents_suggested_parent_idx ON documents (suggested_parent_id);

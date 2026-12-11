-- A single DELETE that cascades through documents, versions and chunks sets
-- a citation's document_id, version_id and chunk_id to NULL one after the
-- other. Once our transaction has updated a row, Postgres rechecks all of its
-- foreign keys on the next update, so the chunk key was checked after the
-- chunk was already gone, and the delete failed. Checking these three keys at
-- commit sees the final row, where the gone parents are NULL.
--
-- Saving an answer still can't cite a chunk that is being deleted:
-- saveExchange locks the cited chunks FOR SHARE before inserting citations.
ALTER TABLE citations
  ALTER CONSTRAINT citations_chunk_id_user_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE citations
  ALTER CONSTRAINT citations_version_id_user_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE citations
  ALTER CONSTRAINT citations_document_id_user_id_fkey DEFERRABLE INITIALLY DEFERRED;

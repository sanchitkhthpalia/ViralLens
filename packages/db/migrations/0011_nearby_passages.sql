-- When an answer abstains, it keeps the closest passages that search found,
-- so the user can see what came nearest. They are stored as citations with
-- kind 'nearby', in the same table as supporting quotes, so deleting a
-- document removes them the same way (Phase 8).
ALTER TABLE citations
  ADD COLUMN kind text NOT NULL DEFAULT 'support' CHECK (kind IN ('support', 'nearby'));

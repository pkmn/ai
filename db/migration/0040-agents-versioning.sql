-- Add declarative `versioning` policy column on `agents` (synced from `arena.versioning` in
-- `static/projects.yml`, e.g. 'canonical') to replace hardcoded slug special-casing.
ALTER TABLE agents
  ADD COLUMN versioning TEXT CHECK (versioning IS NULL OR versioning IN ('canonical'));

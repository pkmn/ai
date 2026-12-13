-- Add optional Superfinal target points (`superfinal_points`) and field cap (`max_entrants`) to
-- `tournaments` so tournament pages, Discord events, registration gates, and the GCP tournament
-- coordinator share a single source of truth.
ALTER TABLE tournaments ADD COLUMN superfinal_points INTEGER
  CHECK (superfinal_points IS NULL OR superfinal_points >= 0);
ALTER TABLE tournaments ADD COLUMN max_entrants INTEGER
  CHECK (max_entrants IS NULL OR max_entrants >= 2);

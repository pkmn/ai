-- Add community format-interest survey responses table for `/arena/survey/`.
CREATE TABLE IF NOT EXISTS survey_responses (
  discord_id TEXT PRIMARY KEY,
  discord_username TEXT NOT NULL,
  responses_json TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_survey_responses_updated_at
  ON survey_responses(updated_at DESC);

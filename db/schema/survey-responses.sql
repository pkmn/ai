-- Community format-interest survey responses submitted on `/arena/survey/`.
--
-- Features: Discord-gated community survey form, live aggregate demand counts, and admin-only
--   per-respondent breakdown in `server/survey.tsx`.
-- Relationships: Keyed on immutable Discord Snowflake `discord_id` (matching `discord_members.id`
--   and optionally joinable to `developers.discord_id` -> `agents` for displaying linked projects).
-- Why standalone: Responses are open to any pkmn.ai Discord guild member regardless of whether
--   they have registered an Arena project, and each member owns one editable record updated
--   atomically via `POST /api/survey`.
CREATE TABLE IF NOT EXISTS survey_responses (
  -- Immutable Discord user Snowflake who submitted this response.
  discord_id TEXT PRIMARY KEY,
  -- Latest Discord username recorded from the respondent's OAuth session on save.
  discord_username TEXT NOT NULL,
  -- JSON object mapping survey format ID -> `{"level":"interested"|"support"|"entered","mods":[...]}`.
  responses_json TEXT NOT NULL,
  -- Optional free-text notes / other formats (visible to staff only).
  notes TEXT NOT NULL DEFAULT '',
  -- Unix timestamp (seconds) when this member first submitted a response.
  created_at INTEGER NOT NULL,
  -- Unix timestamp (seconds) when this member last saved an update.
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_survey_responses_updated_at
  ON survey_responses(updated_at DESC);

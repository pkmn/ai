-- Tracks per-(agent, ladder) upload-eligibility Discord DMs already sent to linked owners.
--
-- Features: Background Discord eligibility DMs (`server/discord.ts` `syncEligibilityDms`) when an
--   agent becomes eligible to submit to an open ladder — after 14-day cooldown + provisional
--   clearing, staff cooldown refunds, newly granted ladder slots, or newly opened/rotated ladders
--   in a qualified slot.
-- Relationships: References `agents(id)` and `ladders(id)` (`ON DELETE CASCADE`). Keyed by
--   `(agent_id, ladder_id)` with `after_version_id` storing the latest activated
--   `agent_versions.id` on that ladder (or `0` before any version activates on that ladder).
-- Why standalone: Eligibility notifications cover both post-activation unlocks and first-time
--   eligibility on newly granted or newly rotated ladders where no `ladder_entries` row exists
--   yet; persisting the marker in SQLite survives VPS restarts/deploys and suppresses duplicate
--   DMs after failed or discarded diagnostic tests.
CREATE TABLE IF NOT EXISTS eligibility_notifications (
  -- Owning Arena agent; deleting an agent cascades its notification markers.
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  -- Ladder epoch for which eligibility was notified; deleting a ladder cascades its markers.
  ladder_id TEXT NOT NULL REFERENCES ladders(id) ON DELETE CASCADE,
  -- Latest activated `agent_versions.id` on this ladder when notified, or 0 for initial
  -- eligibility before activating any version on this ladder.
  after_version_id INTEGER NOT NULL DEFAULT 0 CHECK (after_version_id >= 0),
  -- Unix timestamp (seconds) when this notification marker was recorded.
  notified_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, ladder_id)
);

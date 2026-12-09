-- Backfill existing agent-wide `agents.cooldown_refunded_at` timestamps onto each qualified
-- `agent_ladders` row so historical 14-day cooldown waivers remain intact after decoupling
-- per-ladder cooldown refunds from the 24h diagnostic rate limit.
UPDATE agent_ladders
SET cooldown_refunded_at = (
  SELECT a.cooldown_refunded_at
  FROM agents a
  WHERE a.id = agent_ladders.agent_id
)
WHERE EXISTS (
  SELECT 1
  FROM agents a
  WHERE a.id = agent_ladders.agent_id
    AND a.cooldown_refunded_at IS NOT NULL
);

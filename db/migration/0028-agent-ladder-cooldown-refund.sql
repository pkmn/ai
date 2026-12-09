-- Add per-slot 14-day submission cooldown waivers on `agent_ladders` so staff can waive one
-- ladder's cooldown (e.g. RAND or VGC) without clearing cooldowns on other ladders.
ALTER TABLE agent_ladders ADD COLUMN cooldown_refunded_at INTEGER;

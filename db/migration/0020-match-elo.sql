-- Store point-in-time pre/post MAP Davidson Elo on each completed match for match-history deltas.
ALTER TABLE matches ADD COLUMN p1_elo_before REAL;
ALTER TABLE matches ADD COLUMN p1_elo_after REAL;
ALTER TABLE matches ADD COLUMN p2_elo_before REAL;
ALTER TABLE matches ADD COLUMN p2_elo_after REAL;

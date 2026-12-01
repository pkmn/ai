-- Add public host-measured Metal GPU utilization telemetry to ladder_entries, matches, and smoke_diagnostics.
ALTER TABLE ladder_entries ADD COLUMN mean_gpu_percent REAL NOT NULL DEFAULT 0.0;
ALTER TABLE ladder_entries ADD COLUMN gpu_matches INTEGER NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN p1_game1_gpu_percent REAL;
ALTER TABLE matches ADD COLUMN p1_game2_gpu_percent REAL;
ALTER TABLE matches ADD COLUMN p2_game1_gpu_percent REAL;
ALTER TABLE matches ADD COLUMN p2_game2_gpu_percent REAL;
ALTER TABLE smoke_diagnostics ADD COLUMN p1_gpu_percent REAL;
ALTER TABLE smoke_diagnostics ADD COLUMN p2_gpu_percent REAL;

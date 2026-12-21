-- Persist Game 1 CPU/GPU utilization and protocol error counters on `local_matches` so
-- `g1-complete` crash-recovery restarts preserve full Game 1 telemetry and error buckets.
ALTER TABLE local_matches ADD COLUMN g1_p1_cpu_cores REAL;
ALTER TABLE local_matches ADD COLUMN g1_p2_cpu_cores REAL;
ALTER TABLE local_matches ADD COLUMN g1_p1_gpu_percent REAL;
ALTER TABLE local_matches ADD COLUMN g1_p2_gpu_percent REAL;
ALTER TABLE local_matches ADD COLUMN g1_p1_errors_json TEXT;
ALTER TABLE local_matches ADD COLUMN g1_p2_errors_json TEXT;

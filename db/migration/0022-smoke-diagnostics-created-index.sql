-- Cover recent smoke-diagnostic utilization sums without scanning inline battle logs/stderr.
CREATE INDEX IF NOT EXISTS idx_smoke_diagnostics_created
  ON smoke_diagnostics(created_at, duration_millis);

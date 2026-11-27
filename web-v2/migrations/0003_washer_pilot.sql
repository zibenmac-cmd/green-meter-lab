CREATE TABLE IF NOT EXISTS pilot_gateway_status (
  device_id TEXT PRIMARY KEY,
  reported_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pilot_wash_cycles (
  device_id TEXT NOT NULL,
  id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT NOT NULL,
  event_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  program TEXT,
  PRIMARY KEY (device_id, id)
);
CREATE INDEX IF NOT EXISTS pilot_wash_cycles_start ON pilot_wash_cycles(device_id, started_at DESC);

CREATE TABLE IF NOT EXISTS pilot_phase_marks (
  device_id TEXT NOT NULL,
  cycle_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  phase TEXT NOT NULL,
  PRIMARY KEY (device_id, cycle_id, timestamp)
);

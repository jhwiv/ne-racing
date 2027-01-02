-- RailbirdAI 2027 foundation: durable picks/outcomes, pre-race runners,
-- and archived official results. Apply with:
--   wrangler d1 migrations apply railbird --config wrangler.railbird.toml
--
-- Existing Equibase PP tables (horse, race, pp_entry, ...) are left intact.

CREATE TABLE IF NOT EXISTS picks (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL,
  track TEXT NOT NULL,
  date TEXT NOT NULL,
  race INTEGER NOT NULL,
  pp INTEGER NOT NULL,
  horse_name TEXT,
  bet_type TEXT,
  bet_tag TEXT,
  amount REAL,
  score REAL,
  prob REAL,
  ml TEXT,
  device_id TEXT,
  partner_pp INTEGER,
  partner_name TEXT,
  ts TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_picks_engine_date ON picks (engine, date);
CREATE INDEX IF NOT EXISTS idx_picks_track_date ON picks (track, date);
CREATE INDEX IF NOT EXISTS idx_picks_ts ON picks (ts);

CREATE TABLE IF NOT EXISTS outcomes (
  pick_id TEXT PRIMARY KEY,
  engine TEXT NOT NULL,
  track TEXT NOT NULL,
  date TEXT NOT NULL,
  race INTEGER NOT NULL,
  pp INTEGER NOT NULL,
  position INTEGER,
  payout REAL,
  won INTEGER,
  bet_type TEXT,
  settled_at TEXT NOT NULL,
  FOREIGN KEY (pick_id) REFERENCES picks (id)
);

CREATE INDEX IF NOT EXISTS idx_outcomes_engine_date ON outcomes (engine, date);
CREATE INDEX IF NOT EXISTS idx_outcomes_track_date ON outcomes (track, date);

CREATE TABLE IF NOT EXISTS race_runners (
  track TEXT NOT NULL,
  date TEXT NOT NULL,
  race INTEGER NOT NULL,
  pp INTEGER NOT NULL,
  horse_name TEXT,
  jockey TEXT,
  trainer TEXT,
  ml TEXT,
  scratched INTEGER,
  snapshot_key TEXT NOT NULL,
  snapshot_ts TEXT NOT NULL,
  payload_json TEXT,
  PRIMARY KEY (track, date, race, pp)
);

CREATE INDEX IF NOT EXISTS idx_race_runners_card ON race_runners (track, date);
CREATE INDEX IF NOT EXISTS idx_race_runners_snapshot ON race_runners (snapshot_key);

CREATE TABLE IF NOT EXISTS race_results (
  track TEXT NOT NULL,
  date TEXT NOT NULL,
  race INTEGER NOT NULL,
  official INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT,
  archived_at TEXT NOT NULL,
  PRIMARY KEY (track, date, race)
);

CREATE INDEX IF NOT EXISTS idx_race_results_card ON race_results (track, date);

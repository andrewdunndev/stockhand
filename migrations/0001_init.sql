-- One database per project. `used` is a day number; `db` is what the row costs D1.

-- A file is either in the row (data) or in R2 (key). `size` is its bytes in R2.
CREATE TABLE files (
  hash TEXT PRIMARY KEY,
  key TEXT,
  data BLOB,
  size INTEGER NOT NULL,
  db INTEGER NOT NULL,
  used INTEGER NOT NULL,
  CHECK ((key IS NULL) <> (data IS NULL))
) WITHOUT ROWID;
CREATE INDEX files_used ON files (used, size, db);

-- `files` is a JSON list of every hash the result needs, trees opened.
CREATE TABLE results (
  hash TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  files TEXT NOT NULL,
  db INTEGER NOT NULL,
  used INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX results_used ON results (used, db);

-- One row. `bytes` and `puts` count R2 only; `requests` goes up
-- by 1,000 for one request in 1,000. `swept` is the day of the last full
-- count and sweep.
CREATE TABLE state (
  bytes INTEGER NOT NULL DEFAULT 0,
  puts INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  month TEXT NOT NULL DEFAULT '',
  full INTEGER NOT NULL DEFAULT 0,
  emptying INTEGER NOT NULL DEFAULT 0,
  swept INTEGER NOT NULL DEFAULT 0,
  last_run INTEGER NOT NULL DEFAULT 0
);
-- A new project counts as run, so that it is not overdue before its first hour.
INSERT INTO state (last_run) VALUES (unixepoch());

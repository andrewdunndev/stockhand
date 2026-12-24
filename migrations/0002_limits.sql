-- Who wrote what, what each day used, and the figures that /<project>/usage reads out.

-- `writer` is a farm member's name, or '' without a farm and before this migration.
-- `confirmed` is the member whose own upload agreed, or '!' once one differed.
-- `shape` is the SHA-256 of the sorted output paths.
ALTER TABLE results ADD COLUMN writer TEXT NOT NULL DEFAULT '';
ALTER TABLE results ADD COLUMN confirmed TEXT NOT NULL DEFAULT '';
ALTER TABLE results ADD COLUMN shape TEXT NOT NULL DEFAULT '';
-- Who sent the file first. Only to look up: a removed member's files stay until they are unused.
ALTER TABLE files ADD COLUMN writer TEXT NOT NULL DEFAULT '';

-- `rows` is written rows as D1 bills them, by a sample weighted by size. `puts_today` counts
-- for `day` and is exact. The next four go up by 1,000 for one request in 1,000. All but
-- `objects` and `emptied` start again each month.
ALTER TABLE state ADD COLUMN rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN day INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN puts_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN gets INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN hits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN refused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN agreed INTEGER NOT NULL DEFAULT 0;
-- How many objects `bytes` is the size of, and how often the cache has been emptied.
ALTER TABLE state ADD COLUMN objects INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN emptied INTEGER NOT NULL DEFAULT 0;
UPDATE state SET objects = (SELECT count(*) FROM files WHERE key IS NOT NULL);

-- `who` is a reader's or a member's name, `ci` for other jobs, `*` for the whole project.
CREATE TABLE usage (
  who TEXT NOT NULL,
  day INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (who, day)
) WITHOUT ROWID;

-- `writer` sent another result than the one stored from `first_writer`. `differs` is JSON of at most 4 KB.
CREATE TABLE disagreements (
  hash TEXT NOT NULL,
  writer TEXT NOT NULL,
  first_writer TEXT NOT NULL,
  shape TEXT NOT NULL,
  differs TEXT NOT NULL,
  day INTEGER NOT NULL,
  PRIMARY KEY (hash, writer)
) WITHOUT ROWID;

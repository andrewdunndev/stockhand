-- For a site in front of the cloud. It is not among the migrations of D1.
ALTER TABLE results ADD COLUMN asked INTEGER NOT NULL DEFAULT 0; -- the day of the cloud's last word on it
ALTER TABLE results ADD COLUMN epoch TEXT NOT NULL DEFAULT ''; -- the epoch of that word

-- Always one row: the epoch that the site knows.
CREATE TABLE cloud (epoch TEXT NOT NULL);
INSERT INTO cloud VALUES ('');

-- For a site in front of the cloud. It is not among the migrations of D1.
ALTER TABLE results ADD COLUMN asked INTEGER NOT NULL DEFAULT 0; -- the day of the cloud's last word on it
ALTER TABLE results ADD COLUMN change INTEGER NOT NULL DEFAULT 0; -- how often the epoch had changed by that word

-- Always one row: the epoch that the site knows, and how often it has changed. By the number an answer is known whose
-- request began before the last change, and a result whose last word did: an old epoch can come back.
CREATE TABLE cloud (epoch TEXT NOT NULL DEFAULT '', changes INTEGER NOT NULL DEFAULT 0);
INSERT INTO cloud DEFAULT VALUES;

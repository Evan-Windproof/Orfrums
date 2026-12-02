CREATE TABLE client_limits (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX client_limits_expiry ON client_limits(expires_at);

ALTER TABLE posting_budget ADD COLUMN reply_used INTEGER NOT NULL DEFAULT 0;

DROP TRIGGER threads_posting_budget;
CREATE TRIGGER threads_posting_budget BEFORE INSERT ON threads BEGIN
  INSERT INTO posting_budget(id,window,used) VALUES(1,unixepoch()/60,1)
  ON CONFLICT(id) DO UPDATE SET
    used=CASE WHEN window=excluded.window THEN used+1 ELSE 1 END,
    reply_used=CASE WHEN window=excluded.window THEN reply_used ELSE 0 END,
    window=excluded.window;
  SELECT CASE WHEN (SELECT used FROM posting_budget WHERE id=1) >
    COALESCE((SELECT CAST(value AS INTEGER) FROM site_settings WHERE key='write_limit'),10)
    THEN RAISE(ABORT,'posting_budget_exceeded') END;
END;

DROP TRIGGER replies_posting_budget;
CREATE TRIGGER replies_posting_budget BEFORE INSERT ON replies BEGIN
  INSERT INTO posting_budget(id,window,used,reply_used) VALUES(1,unixepoch()/60,0,1)
  ON CONFLICT(id) DO UPDATE SET
    used=CASE WHEN window=excluded.window THEN used ELSE 0 END,
    reply_used=CASE WHEN window=excluded.window THEN reply_used+1 ELSE 1 END,
    window=excluded.window;
  SELECT CASE WHEN (SELECT reply_used FROM posting_budget WHERE id=1) >
    COALESCE((SELECT CAST(value AS INTEGER) FROM site_settings WHERE key='reply_write_limit'),30)
    THEN RAISE(ABORT,'posting_budget_exceeded') END;
END;

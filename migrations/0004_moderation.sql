ALTER TABLE threads ADD COLUMN moderation_state TEXT;
ALTER TABLE replies ADD COLUMN moderation_state TEXT;

CREATE VIEW visible_threads AS SELECT * FROM threads WHERE moderation_state IS NOT 'hidden';
CREATE VIEW visible_replies AS SELECT r.* FROM replies r JOIN visible_threads t ON t.id=r.thread_id
  WHERE r.moderation_state IS NULL OR r.moderation_state IN ('normal','under_review','pending_re_review');

CREATE TABLE moderation_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('thread','reply')),
  target_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  owner_hash TEXT,
  status TEXT NOT NULL CHECK(status IN ('under_review','pending_re_review','locked','hidden','withdrawn','deleted')),
  emergency INTEGER NOT NULL CHECK(emergency IN (0,1)),
  rule TEXT NOT NULL, rule_version TEXT NOT NULL,
  reason TEXT NOT NULL, evidence TEXT NOT NULL, public_summary TEXT NOT NULL, public_evidence TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deadline_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+24 hours')),
  finalized_at TEXT,
  response_kind TEXT CHECK(response_kind IN ('admit','appeal')),
  response_body TEXT, responded_at TEXT,
  action TEXT NOT NULL, action_reason TEXT NOT NULL DEFAULT '', action_detail TEXT NOT NULL DEFAULT '',
  target_gone_at TEXT
);
CREATE UNIQUE INDEX moderation_current_target ON moderation_cases(target_kind,target_id)
  WHERE status IN ('under_review','pending_re_review','locked','hidden');
CREATE INDEX moderation_deadlines ON moderation_cases(status,deadline_at);
CREATE INDEX moderation_gone ON moderation_cases(target_gone_at);
CREATE INDEX moderation_thread ON moderation_cases(thread_id,id DESC);

CREATE TABLE moderation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER, target_kind TEXT, target_id INTEGER,
  rule TEXT, rule_version TEXT, status TEXT NOT NULL,
  action TEXT NOT NULL, summary TEXT NOT NULL,
  started_at TEXT, finalized_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TRIGGER moderation_started AFTER INSERT ON moderation_cases BEGIN
  UPDATE threads SET moderation_state=NEW.status WHERE NEW.target_kind='thread' AND id=NEW.target_id AND NEW.status!='deleted';
  UPDATE replies SET moderation_state=NEW.status WHERE NEW.target_kind='reply' AND id=NEW.target_id AND NEW.status!='deleted';
  DELETE FROM threads WHERE NEW.status='deleted' AND NEW.target_kind='thread' AND id=NEW.target_id;
  DELETE FROM replies WHERE NEW.status='deleted' AND NEW.target_kind='reply' AND id=NEW.target_id;
  INSERT INTO moderation_events(case_id,target_kind,target_id,rule,rule_version,status,action,summary,started_at,finalized_at)
  VALUES(NEW.id,NEW.target_kind,NEW.target_id,NEW.rule,NEW.rule_version,NEW.status,NEW.action,NEW.public_summary,NEW.started_at,NEW.finalized_at);
END;
CREATE TRIGGER moderation_changed AFTER UPDATE OF status,action ON moderation_cases BEGIN
  UPDATE threads SET moderation_state=CASE
    WHEN NEW.status='withdrawn' THEN 'normal' WHEN NEW.emergency=1 THEN 'hidden' ELSE NEW.status END
    WHERE NEW.target_kind='thread' AND id=NEW.target_id AND NEW.status!='deleted';
  UPDATE replies SET moderation_state=CASE
    WHEN NEW.status='withdrawn' THEN 'normal' WHEN NEW.emergency=1 THEN 'hidden' ELSE NEW.status END
    WHERE NEW.target_kind='reply' AND id=NEW.target_id AND NEW.status!='deleted';
  DELETE FROM threads WHERE NEW.status='deleted' AND NEW.target_kind='thread' AND id=NEW.target_id;
  DELETE FROM replies WHERE NEW.status='deleted' AND NEW.target_kind='reply' AND id=NEW.target_id;
  INSERT INTO moderation_events(case_id,target_kind,target_id,rule,rule_version,status,action,summary,started_at,finalized_at)
  VALUES(NEW.id,NEW.target_kind,NEW.target_id,NEW.rule,NEW.rule_version,NEW.status,NEW.action,NEW.action_reason,NEW.started_at,NEW.finalized_at);
END;
CREATE TRIGGER moderation_thread_removed AFTER DELETE ON threads BEGIN
  UPDATE moderation_cases SET target_gone_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE target_kind='thread' AND target_id=OLD.id AND target_gone_at IS NULL;
END;
CREATE TRIGGER moderation_reply_removed AFTER DELETE ON replies BEGIN
  UPDATE moderation_cases SET target_gone_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE target_kind='reply' AND target_id=OLD.id AND target_gone_at IS NULL;
END;

CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('thread','reply')),
  target_id INTEGER NOT NULL,
  category TEXT NOT NULL, note TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX pending_reports ON reports(status,id DESC);
CREATE INDEX reports_target ON reports(target_kind,target_id,category,created_at);
CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE INDEX admin_session_expiry ON admin_sessions(expires_at);
CREATE TABLE moderation_budgets (name TEXT PRIMARY KEY, window INTEGER NOT NULL, used INTEGER NOT NULL);
CREATE TABLE site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TRIGGER settings_inserted AFTER INSERT ON site_settings BEGIN
  INSERT INTO moderation_events(status,action,summary) VALUES('updated','setting',NEW.key || ': ' || NEW.value);
END;
CREATE TRIGGER settings_updated AFTER UPDATE ON site_settings WHEN OLD.value != NEW.value BEGIN
  INSERT INTO moderation_events(status,action,summary) VALUES('updated','setting',NEW.key || ': ' || OLD.value || ' → ' || NEW.value);
END;

-- Keep the existing anonymous site-wide budget, with an administrator-configured limit.
DROP TRIGGER threads_posting_budget;
CREATE TRIGGER threads_posting_budget BEFORE INSERT ON threads BEGIN
  INSERT INTO posting_budget(id,window,used) VALUES(1,unixepoch()/60,1)
  ON CONFLICT(id) DO UPDATE SET used=CASE WHEN window=excluded.window THEN used+1 ELSE 1 END, window=excluded.window;
  SELECT CASE WHEN (SELECT used FROM posting_budget WHERE id=1) >
    COALESCE((SELECT CAST(value AS INTEGER) FROM site_settings WHERE key='write_limit'),10)
    THEN RAISE(ABORT,'posting_budget_exceeded') END;
END;
DROP TRIGGER replies_posting_budget;
CREATE TRIGGER replies_posting_budget BEFORE INSERT ON replies BEGIN
  INSERT INTO posting_budget(id,window,used) VALUES(1,unixepoch()/60,1)
  ON CONFLICT(id) DO UPDATE SET used=CASE WHEN window=excluded.window THEN used+1 ELSE 1 END, window=excluded.window;
  SELECT CASE WHEN (SELECT used FROM posting_budget WHERE id=1) >
    COALESCE((SELECT CAST(value AS INTEGER) FROM site_settings WHERE key='write_limit'),10)
    THEN RAISE(ABORT,'posting_budget_exceeded') END;
END;

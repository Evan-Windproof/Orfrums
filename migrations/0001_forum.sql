CREATE TABLE boards (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name_zh TEXT NOT NULL,
  name_en TEXT NOT NULL,
  description_zh TEXT NOT NULL,
  description_en TEXT NOT NULL,
  display_order INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  title TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_activity_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  status TEXT NOT NULL DEFAULT 'normal' CHECK (status IN ('normal','under_review','locked')),
  ownership_token_hash TEXT NOT NULL
);

CREATE TABLE replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ownership_token_hash TEXT NOT NULL
);

CREATE INDEX threads_board_activity ON threads (board_id, last_activity_at DESC, id DESC);
CREATE INDEX replies_thread_created ON replies (thread_id, created_at, id);

-- The trigger runs in the same transaction as the insert, including cascading deletes.
CREATE TRIGGER threads_keep_latest AFTER INSERT ON threads BEGIN
  DELETE FROM threads WHERE id IN (
    SELECT id FROM threads WHERE board_id = NEW.board_id
    ORDER BY last_activity_at DESC, id DESC LIMIT -1 OFFSET 120
  );
END;

-- One anonymous, site-wide write budget. No IP addresses or client identifiers.
CREATE TABLE posting_budget (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  window INTEGER NOT NULL,
  used INTEGER NOT NULL
);

CREATE TRIGGER threads_posting_budget BEFORE INSERT ON threads BEGIN
  INSERT INTO posting_budget (id, window, used)
  VALUES (1, unixepoch() / 60, 1)
  ON CONFLICT(id) DO UPDATE SET
    used = CASE WHEN window = excluded.window THEN used + 1 ELSE 1 END,
    window = excluded.window;
  SELECT CASE WHEN (SELECT used FROM posting_budget WHERE id = 1) > 10
    THEN RAISE(ABORT, 'posting_budget_exceeded') END;
END;

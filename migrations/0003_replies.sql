ALTER TABLE replies ADD COLUMN is_op INTEGER NOT NULL DEFAULT 0 CHECK (is_op IN (0, 1));
ALTER TABLE replies ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX replies_thread_request ON replies(thread_id, request_id);

-- Share the existing anonymous write budget. A failed statement rolls it back.
CREATE TRIGGER replies_posting_budget BEFORE INSERT ON replies BEGIN
  INSERT INTO posting_budget (id, window, used)
  VALUES (1, unixepoch() / 60, 1)
  ON CONFLICT(id) DO UPDATE SET
    used = CASE WHEN window = excluded.window THEN used + 1 ELSE 1 END,
    window = excluded.window;
  SELECT CASE WHEN (SELECT used FROM posting_budget WHERE id = 1) > 10
    THEN RAISE(ABORT, 'posting_budget_exceeded') END;
END;

CREATE TRIGGER replies_bump_thread AFTER INSERT ON replies BEGIN
  UPDATE threads SET last_activity_at = MAX(
    NEW.created_at,
    (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', MAX(other.last_activity_at), '+0.001 seconds')
     FROM threads other WHERE other.board_id = threads.board_id)
  ) WHERE id = NEW.thread_id;
END;

ALTER TABLE reports ADD COLUMN outcome TEXT CHECK(outcome IN ('dismissed','handled','review_started'));
ALTER TABLE moderation_cases ADD COLUMN report_id INTEGER;

CREATE TRIGGER moderation_resolve_report AFTER INSERT ON moderation_cases
WHEN NEW.report_id IS NOT NULL BEGIN
  UPDATE reports SET status='resolved', outcome='review_started'
    WHERE id=NEW.report_id AND status='pending'
      AND target_kind=NEW.target_kind AND target_id=NEW.target_id;
END;

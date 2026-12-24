-- 0034 Merging issues (T-305b-2c-2, FR-3.6, ADR-055). A merged issue is closed and points at the issue its conversations
-- continue on. Expand only: one nullable column.

ALTER TABLE issues ADD COLUMN merged_into_issue_id text;
ALTER TABLE issues ADD CONSTRAINT issues_merged_into_fk FOREIGN KEY (workspace_id, merged_into_issue_id)
  REFERENCES issues (workspace_id, id) ON DELETE SET NULL (merged_into_issue_id);
ALTER TABLE issues ADD CONSTRAINT issues_merged_is_closed
  CHECK (merged_into_issue_id IS NULL OR (status_category = 'closed' AND merged_into_issue_id <> id));
CREATE INDEX issues_merged_into_idx ON issues (workspace_id, merged_into_issue_id) WHERE merged_into_issue_id IS NOT NULL;

-- Metrics (ADR-052): merged issues leave the created / first response / resolved numbers of their days, and an SLA timer
-- that moves to another issue may change channel.
DROP TRIGGER issues_metrics_update ON issues;
CREATE TRIGGER issues_metrics_update AFTER UPDATE ON issues FOR EACH ROW
  WHEN (OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.first_response_at IS DISTINCT FROM NEW.first_response_at
     OR OLD.resolved_at IS DISTINCT FROM NEW.resolved_at OR OLD.closed_at IS DISTINCT FROM NEW.closed_at
     OR OLD.status_category IS DISTINCT FROM NEW.status_category OR OLD.channel_kind IS DISTINCT FROM NEW.channel_kind
     OR OLD.merged_into_issue_id IS DISTINCT FROM NEW.merged_into_issue_id)
  EXECUTE FUNCTION metrics_mark_issue();
DROP TRIGGER sla_targets_metrics_update ON sla_targets;
CREATE TRIGGER sla_targets_metrics_update AFTER UPDATE ON sla_targets FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state OR OLD.finished_at IS DISTINCT FROM NEW.finished_at
     OR OLD.issue_id IS DISTINCT FROM NEW.issue_id OR OLD.metric IS DISTINCT FROM NEW.metric)
  EXECUTE FUNCTION metrics_mark_sla();

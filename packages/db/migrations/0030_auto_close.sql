-- 0030 Built-in auto-close: resolved issues close after 7 days (T-404b, FR-6 MVP, ADR-050).

-- Resolved issues by the time they were resolved (the job's scan).
CREATE INDEX issues_resolved_at_idx ON issues (resolved_at) WHERE status_category = 'resolved';

-- Cross-tenant (ADR-022 registry): resolved issues whose resolution is at or before the cutoff. Ids only; the job
-- re-checks and closes each inside its own tenant transaction.
CREATE OR REPLACE FUNCTION issues_auto_close_due(p_cutoff timestamptz, p_limit integer)
  RETURNS TABLE (workspace_id text, issue_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT i.workspace_id, i.id FROM issues i
    WHERE i.status_category = 'resolved' AND i.resolved_at <= p_cutoff
    ORDER BY i.resolved_at
    LIMIT least(greatest(p_limit, 1), 500)
  $$;
REVOKE ALL ON FUNCTION issues_auto_close_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION issues_auto_close_due(timestamptz, integer) TO tickzy_app;

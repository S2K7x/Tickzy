-- 0024 Slack data erasure after disconnect (T-310a, ADR-044, threat model §6.4).

ALTER TABLE channel_connections
  ADD COLUMN revoked_at  timestamptz,
  ADD COLUMN erase_after timestamptz,
  ADD COLUMN erased_at   timestamptz;

-- Erasure removes a connection's triage-thread rows.
GRANT DELETE ON issue_slack_threads TO tickzy_app;

-- Cross-tenant (ADR-022 registry): which revoked Slack connections are due. Ids only.
CREATE OR REPLACE FUNCTION slack_erasures_due(p_limit integer)
  RETURNS TABLE (workspace_id text, connection_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT c.workspace_id, c.id FROM channel_connections c
    WHERE c.kind = 'slack' AND c.status = 'revoked' AND c.erased_at IS NULL AND c.erase_after <= now()
    ORDER BY c.erase_after
    LIMIT least(greatest(p_limit, 1), 100)
  $$;

-- Workspace-scoped (needs app.workspace_id): raw events of a revoked connection. The app role cannot delete
-- inbound events otherwise (retention runs through purge_inbound_events).
CREATE OR REPLACE FUNCTION erase_connection_inbound_events(p_connection_id text)
  RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    WITH gone AS (
      DELETE FROM inbound_events e
      WHERE e.workspace_id = app_workspace_id() AND e.connection_id = p_connection_id
        AND EXISTS (SELECT 1 FROM channel_connections c WHERE c.id = p_connection_id AND c.workspace_id = app_workspace_id() AND c.status = 'revoked')
      RETURNING 1
    )
    SELECT count(*)::int FROM gone
  $$;

-- Workspace-scoped: the previous title in title-change history of issues whose Slack content was erased.
-- issue_events stays append-only for the app role; only this redaction may rewrite it.
CREATE OR REPLACE FUNCTION redact_issue_title_history(p_issue_ids text[])
  RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    WITH done AS (
      UPDATE issue_events SET data = jsonb_set(data, '{changes,title,from}', '"(removed)"'::jsonb)
      WHERE workspace_id = app_workspace_id() AND issue_id = ANY (p_issue_ids) AND type = 'issue.updated'
        AND data #> '{changes,title,from}' IS NOT NULL
      RETURNING 1
    )
    SELECT count(*)::int FROM done
  $$;

REVOKE ALL ON FUNCTION slack_erasures_due(integer), erase_connection_inbound_events(text), redact_issue_title_history(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION slack_erasures_due(integer), erase_connection_inbound_events(text), redact_issue_title_history(text[]) TO tickzy_app;

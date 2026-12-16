-- 0032 Analytics rollups (T-405, FR-10.1, ADR-052). Dashboards read `metrics_daily` (one row per workspace, UTC day and
-- channel), never the hot tables. Rows are recomputed by the worker from the issues and SLA timers of that day. Which
-- days need it is recorded by triggers in `metrics_dirty` — in the same transaction as the change, so no write path can
-- forget it. The marks have no unique key on purpose: concurrent issue transactions must never wait on each other's
-- marks; the job reads them per (workspace, day) and deletes what it processed.

CREATE TABLE metrics_daily (
  workspace_id                text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day                         date NOT NULL,
  channel                     text NOT NULL,
  created                     integer NOT NULL DEFAULT 0 CHECK (created >= 0),
  first_responses             integer NOT NULL DEFAULT 0 CHECK (first_responses >= 0),
  first_response_seconds      integer[] NOT NULL DEFAULT '{}',
  resolved                    integer NOT NULL DEFAULT 0 CHECK (resolved >= 0),
  resolution_seconds          integer[] NOT NULL DEFAULT '{}',
  sla_first_response_met      integer NOT NULL DEFAULT 0,
  sla_first_response_missed   integer NOT NULL DEFAULT 0,
  sla_next_response_met       integer NOT NULL DEFAULT 0,
  sla_next_response_missed    integer NOT NULL DEFAULT 0,
  sla_follow_up_met           integer NOT NULL DEFAULT 0,
  sla_follow_up_missed        integer NOT NULL DEFAULT 0,
  sla_resolution_met          integer NOT NULL DEFAULT 0,
  sla_resolution_missed       integer NOT NULL DEFAULT 0,
  computed_at                 timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, day, channel),
  CHECK (cardinality(first_response_seconds) = first_responses),
  CHECK (cardinality(resolution_seconds) = resolved)
);
ALTER TABLE metrics_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE metrics_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON metrics_daily
  USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
GRANT SELECT, INSERT, DELETE ON metrics_daily TO tickzy_app;

CREATE TABLE metrics_dirty (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL,
  day           date NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX metrics_dirty_day_idx ON metrics_dirty (workspace_id, day);
ALTER TABLE metrics_dirty ENABLE ROW LEVEL SECURITY;
ALTER TABLE metrics_dirty FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON metrics_dirty
  USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
-- The app reads (freshness) and deletes (after a recompute) its own marks; marks are written only by the triggers.
GRANT SELECT, DELETE ON metrics_dirty TO tickzy_app;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON metrics_daily FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY definer_owner_access ON metrics_dirty FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Read paths of the recompute (per workspace and day range).
CREATE INDEX issues_ws_created_idx ON issues (workspace_id, created_at);
CREATE INDEX issues_ws_first_response_idx ON issues (workspace_id, first_response_at) WHERE first_response_at IS NOT NULL;
CREATE INDEX issues_ws_done_idx ON issues (workspace_id, (coalesce(resolved_at, closed_at))) WHERE status_category IN ('resolved', 'closed');
CREATE INDEX sla_targets_ws_finished_idx ON sla_targets (workspace_id, finished_at) WHERE state IN ('achieved', 'breached');

-- The UTC day of a timestamp (NULL stays NULL).
CREATE OR REPLACE FUNCTION metrics_day(p timestamptz) RETURNS date
  LANGUAGE sql IMMUTABLE AS $$ SELECT (p AT TIME ZONE 'UTC')::date $$;

-- Marks the days an issue change can move a number on: its creation, first response and resolution days, before and
-- after. When the issue's channel or ignored-ness changes, the days its SLA timers finished on are marked too.
-- SECURITY DEFINER so the mark is written whatever the caller's context (it carries the row's own workspace).
CREATE OR REPLACE FUNCTION metrics_mark_issue() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO metrics_dirty (workspace_id, day)
    SELECT DISTINCT NEW.workspace_id, d FROM unnest(ARRAY[
      metrics_day(NEW.created_at), metrics_day(NEW.first_response_at), metrics_day(coalesce(NEW.resolved_at, NEW.closed_at)),
      CASE WHEN TG_OP = 'UPDATE' THEN metrics_day(OLD.created_at) END,
      CASE WHEN TG_OP = 'UPDATE' THEN metrics_day(OLD.first_response_at) END,
      CASE WHEN TG_OP = 'UPDATE' THEN metrics_day(coalesce(OLD.resolved_at, OLD.closed_at)) END
    ]) AS d WHERE d IS NOT NULL;
  IF TG_OP = 'UPDATE' AND (OLD.channel_kind IS DISTINCT FROM NEW.channel_kind
      OR (OLD.status_category = 'ignored') IS DISTINCT FROM (NEW.status_category = 'ignored')) THEN
    INSERT INTO metrics_dirty (workspace_id, day)
      SELECT DISTINCT NEW.workspace_id, metrics_day(s.finished_at) FROM sla_targets s
      WHERE s.workspace_id = NEW.workspace_id AND s.issue_id = NEW.id AND s.state IN ('achieved', 'breached') AND s.finished_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION metrics_mark_issue() FROM PUBLIC;
CREATE TRIGGER issues_metrics_insert AFTER INSERT ON issues FOR EACH ROW EXECUTE FUNCTION metrics_mark_issue();
CREATE TRIGGER issues_metrics_update AFTER UPDATE ON issues FOR EACH ROW
  WHEN (OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.first_response_at IS DISTINCT FROM NEW.first_response_at
     OR OLD.resolved_at IS DISTINCT FROM NEW.resolved_at OR OLD.closed_at IS DISTINCT FROM NEW.closed_at
     OR OLD.status_category IS DISTINCT FROM NEW.status_category OR OLD.channel_kind IS DISTINCT FROM NEW.channel_kind)
  EXECUTE FUNCTION metrics_mark_issue();

-- Marks the day an SLA timer finished on (before and after a change).
CREATE OR REPLACE FUNCTION metrics_mark_sla() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO metrics_dirty (workspace_id, day)
    SELECT DISTINCT NEW.workspace_id, d FROM unnest(ARRAY[
      metrics_day(NEW.finished_at), CASE WHEN TG_OP = 'UPDATE' THEN metrics_day(OLD.finished_at) END
    ]) AS d WHERE d IS NOT NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION metrics_mark_sla() FROM PUBLIC;
CREATE TRIGGER sla_targets_metrics_insert AFTER INSERT ON sla_targets FOR EACH ROW
  WHEN (NEW.finished_at IS NOT NULL) EXECUTE FUNCTION metrics_mark_sla();
CREATE TRIGGER sla_targets_metrics_update AFTER UPDATE ON sla_targets FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state OR OLD.finished_at IS DISTINCT FROM NEW.finished_at)
  EXECUTE FUNCTION metrics_mark_sla();

-- Cross-tenant (ADR-022 registry): (workspace, day) pairs waiting for a recompute, oldest mark first. Pairs only; the
-- job recomputes each inside its own tenant transaction.
CREATE OR REPLACE FUNCTION metrics_dirty_pending(p_limit integer)
  RETURNS TABLE (workspace_id text, day date)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT d.workspace_id, d.day FROM metrics_dirty d
    GROUP BY d.workspace_id, d.day
    ORDER BY min(d.id)
    LIMIT least(greatest(p_limit, 1), 1000)
  $$;
REVOKE ALL ON FUNCTION metrics_dirty_pending(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION metrics_dirty_pending(integer) TO tickzy_app;

-- Cross-tenant (ADR-022 registry): drops marks of workspaces that no longer exist (deleted after the mark was written).
CREATE OR REPLACE FUNCTION metrics_dirty_drop_orphans() RETURNS integer
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
    WITH gone AS (DELETE FROM metrics_dirty d WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = d.workspace_id) RETURNING 1)
    SELECT count(*)::int FROM gone
  $$;
REVOKE ALL ON FUNCTION metrics_dirty_drop_orphans() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION metrics_dirty_drop_orphans() TO tickzy_app;

-- Backfill: every day that already has activity is computed by the first run of the job.
INSERT INTO metrics_dirty (workspace_id, day)
  SELECT DISTINCT workspace_id, d FROM (
    SELECT workspace_id, metrics_day(created_at) AS d FROM issues
    UNION SELECT workspace_id, metrics_day(first_response_at) FROM issues WHERE first_response_at IS NOT NULL
    UNION SELECT workspace_id, metrics_day(coalesce(resolved_at, closed_at)) FROM issues WHERE coalesce(resolved_at, closed_at) IS NOT NULL
    UNION SELECT workspace_id, metrics_day(finished_at) FROM sla_targets WHERE finished_at IS NOT NULL
  ) s;

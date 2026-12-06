-- 0025 SLA persistence (T-402a, ADR-011/045/046, FR-5.1–5.4).
-- business_schedules: opening hours (time zone, weekly hours, holidays) — `definition` is validated by
--   @tickzy/shared/sla (businessScheduleSchema) before it is stored.
-- sla_policies: ordered policies; the first enabled policy whose conditions match an issue applies.
-- sla_targets: one row per timer of an issue (finished timers are kept as history; at most one unfinished per metric).
-- The checker job finds due timers across workspaces through one narrow SECURITY DEFINER function (ids only).

CREATE TABLE business_schedules (
  id           text PRIMARY KEY CHECK (id LIKE 'bsc\_%'),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  definition   jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND definition ? 'timezone' AND definition ? 'weekly'),
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX business_schedules_name_uniq ON business_schedules (workspace_id, lower(name)) WHERE archived_at IS NULL;

CREATE TABLE sla_policies (
  id                  text PRIMARY KEY CHECK (id LIKE 'slp\_%'),
  workspace_id        text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  position            integer NOT NULL CHECK (position >= 0),
  enabled             boolean NOT NULL DEFAULT true,
  -- {priority?: [...], channel?: [...], tier?: [...], account_ids?: [...]} — every present list must match (AND).
  conditions          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(conditions) = 'object'),
  -- {first_response?: {minutes, schedule_ids}, next_response?: …, follow_up?: …, resolution?: …}
  targets             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(targets) = 'object'),
  pause_resolution_in text[] NOT NULL DEFAULT '{}'
    CHECK (pause_resolution_in <@ ARRAY['triage','waiting_on_us','waiting_on_customer','blocked']::text[]),
  warn_percent        integer NOT NULL DEFAULT 80 CHECK (warn_percent BETWEEN 50 AND 99),
  archived_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX sla_policies_name_uniq ON sla_policies (workspace_id, lower(name)) WHERE archived_at IS NULL;

-- The policy an issue was matched to (NULL: none matched / no policies).
ALTER TABLE issues ADD COLUMN sla_policy_id text;
ALTER TABLE issues ADD CONSTRAINT issues_sla_policy_fk FOREIGN KEY (workspace_id, sla_policy_id) REFERENCES sla_policies (workspace_id, id);

CREATE TABLE sla_targets (
  id           text PRIMARY KEY CHECK (id LIKE 'slt\_%'),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  issue_id     text NOT NULL,
  policy_id    text NOT NULL,
  metric       text NOT NULL CHECK (metric IN ('first_response', 'next_response', 'follow_up', 'resolution')),
  state        text NOT NULL CHECK (state IN ('running', 'paused', 'achieved', 'breached', 'canceled')),
  target_ms    bigint NOT NULL CHECK (target_ms > 0),
  -- The schedules this timer counts in (fixed when it starts; empty = 24/7).
  schedule_ids text[] NOT NULL DEFAULT '{}',
  started_at   timestamptz NOT NULL,
  consumed_ms  bigint NOT NULL DEFAULT 0 CHECK (consumed_ms >= 0 AND consumed_ms <= target_ms),
  resumed_at   timestamptz,
  due_at       timestamptz,
  warn_at      timestamptz,
  warned_at    timestamptz,
  finished_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, issue_id) REFERENCES issues (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, policy_id) REFERENCES sla_policies (workspace_id, id),
  CHECK ((state = 'running') = (resumed_at IS NOT NULL)),
  CHECK (state = 'running' OR (due_at IS NULL AND warn_at IS NULL)),
  CHECK ((state IN ('achieved', 'breached', 'canceled')) = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX sla_targets_one_open ON sla_targets (issue_id, metric) WHERE state IN ('running', 'paused');
CREATE INDEX sla_targets_issue ON sla_targets (workspace_id, issue_id, created_at);
CREATE INDEX sla_targets_due ON sla_targets (due_at) WHERE state = 'running';
CREATE INDEX sla_targets_warn ON sla_targets (warn_at) WHERE state = 'running' AND warned_at IS NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['business_schedules', 'sla_policies', 'sla_targets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id())', t);
    EXECUTE format('CREATE POLICY definer_owner_access ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO tickzy_app', t);
  END LOOP;
END $$;

-- Cross-tenant (ADR-022 registry): running timers whose deadline or warning time has come. Ids only; the job then
-- works on each inside its own tenant transaction.
CREATE OR REPLACE FUNCTION sla_targets_due(p_now timestamptz, p_limit integer)
  RETURNS TABLE (workspace_id text, target_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT t.workspace_id, t.id FROM sla_targets t
    WHERE t.state = 'running' AND (t.due_at <= p_now OR (t.warned_at IS NULL AND t.warn_at <= p_now))
    ORDER BY least(t.due_at, coalesce(t.warn_at, t.due_at))
    LIMIT least(greatest(p_limit, 1), 500)
  $$;
REVOKE ALL ON FUNCTION sla_targets_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sla_targets_due(timestamptz, integer) TO tickzy_app;

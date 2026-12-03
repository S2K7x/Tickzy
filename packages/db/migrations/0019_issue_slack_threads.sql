-- 0019 internal Slack triage threads (T-307, ADR-041; threat model §6.2). At most one triage thread per issue:
-- claimed before posting (state 'posting' + claimed_at), completed with the thread's ts ('posted') or 'skipped' with
-- the reason (e.g. the channel became shared). Replies in the thread are found by (endpoint_id, thread_ts).
CREATE TABLE issue_slack_threads (
  workspace_id  text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  issue_id      text NOT NULL,
  endpoint_id   text NOT NULL,
  channel_id    text NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 40),
  thread_ts     text CHECK (thread_ts IS NULL OR thread_ts ~ '^[0-9]{1,12}\.[0-9]{1,9}$'),
  state         text NOT NULL CHECK (state IN ('posting', 'posted', 'skipped')),
  detail        text CHECK (detail IS NULL OR length(detail) <= 300),
  -- The job that may post: set atomically (a concurrent claim re-checks the row after the first commits).
  claim_token   text CHECK (claim_token IS NULL OR length(claim_token) BETWEEN 16 AND 64),
  claimed_at    timestamptz NOT NULL DEFAULT now(),
  posted_at     timestamptz,
  PRIMARY KEY (workspace_id, issue_id),
  FOREIGN KEY (workspace_id, issue_id) REFERENCES issues (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, endpoint_id) REFERENCES channel_endpoints (workspace_id, id) ON DELETE CASCADE,
  CHECK ((state = 'posted') = (thread_ts IS NOT NULL))
);
CREATE UNIQUE INDEX issue_slack_threads_thread_uniq ON issue_slack_threads (endpoint_id, thread_ts) WHERE thread_ts IS NOT NULL;

ALTER TABLE issue_slack_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE issue_slack_threads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON issue_slack_threads USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON issue_slack_threads FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
GRANT SELECT, INSERT, UPDATE ON issue_slack_threads TO tickzy_app;

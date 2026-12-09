-- 0029 SLA notifications in Slack (T-402b-3b, ADR-049). Two deliveries on top of the in-app rows (ADR-047):
--  * a direct message from the Tickzy app to each recipient's own Slack account (found by their account email), with a
--    per-member opt-out next to the email one (default on). `notifications.slack_sent_at` is the DM claim.
--  * one short notice per SLA announcement in the issue's internal triage thread (ADR-041), if the issue has one.
--    `issue_slack_notices` is that claim; it hangs off the thread row, so Slack erasure (ADR-044) removes it too.
ALTER TABLE notification_preferences ADD COLUMN slack_sla boolean NOT NULL DEFAULT true;
GRANT UPDATE (slack_sla) ON notification_preferences TO tickzy_app;

ALTER TABLE notifications ADD COLUMN slack_sent_at timestamptz;
GRANT UPDATE (slack_sent_at) ON notifications TO tickzy_app;

CREATE TABLE issue_slack_notices (
  workspace_id  text NOT NULL,
  issue_id      text NOT NULL,
  dedupe_key    text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  state         text NOT NULL CHECK (state IN ('posted', 'skipped')),
  detail        text CHECK (detail IS NULL OR length(detail) <= 300),
  message_ts    text CHECK (message_ts IS NULL OR message_ts ~ '^[0-9]{1,12}\.[0-9]{1,9}$'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, dedupe_key),
  FOREIGN KEY (workspace_id, issue_id) REFERENCES issue_slack_threads (workspace_id, issue_id) ON DELETE CASCADE,
  CHECK ((state = 'posted') = (message_ts IS NOT NULL))
);
CREATE INDEX issue_slack_notices_issue_idx ON issue_slack_notices (workspace_id, issue_id);

ALTER TABLE issue_slack_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE issue_slack_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON issue_slack_notices USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON issue_slack_notices FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
-- Written once (the claim and its outcome in one INSERT); never updated or deleted by the app (rows go with the thread).
GRANT SELECT, INSERT ON issue_slack_notices TO tickzy_app;

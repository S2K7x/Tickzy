-- 0027 in-app notifications (T-402b-2, ADR-047). One row per recipient and announcement. Personal: a member sees and
-- marks read only their own rows (RLS on app_user_id(), on top of tenant isolation, like saved views). The worker
-- inserts them without a user context (INSERT is checked against the tenant only). `dedupe_key` makes the consumer
-- idempotent: a replayed job inserts nothing new (ON CONFLICT DO NOTHING).
CREATE TABLE notifications (
  id            text PRIMARY KEY CHECK (id LIKE 'ntf\_%'),
  workspace_id  text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('sla.warning', 'sla.breached')),
  issue_id      text NOT NULL,
  data          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object' AND pg_column_size(data) <= 1024),
  dedupe_key    text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  read_at       timestamptz,
  UNIQUE (workspace_id, user_id, dedupe_key),
  FOREIGN KEY (workspace_id, issue_id) REFERENCES issues (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX notifications_user_idx ON notifications (workspace_id, user_id, id DESC);
CREATE INDEX notifications_unread_idx ON notifications (workspace_id, user_id) WHERE read_at IS NULL;
CREATE INDEX notifications_issue_idx ON notifications (workspace_id, issue_id);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY notifications_own_read ON notifications FOR SELECT
  USING (workspace_id = app_workspace_id() AND user_id = app_user_id());
CREATE POLICY notifications_own_update ON notifications FOR UPDATE
  USING (workspace_id = app_workspace_id() AND user_id = app_user_id())
  WITH CHECK (workspace_id = app_workspace_id() AND user_id = app_user_id());
CREATE POLICY notifications_insert ON notifications FOR INSERT
  WITH CHECK (workspace_id = app_workspace_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON notifications FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
-- Only read_at may change; nothing is deleted by the app (rows go with their issue, user or workspace).
GRANT SELECT, INSERT ON notifications TO tickzy_app;
GRANT UPDATE (read_at) ON notifications TO tickzy_app;

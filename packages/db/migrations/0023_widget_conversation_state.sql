-- 0023 (T-308c, ADR-043): per widget conversation — when the visitor last had the chat open (seen), when we last
-- emailed them about unseen team replies (claimed atomically, so concurrent jobs never send twice), and their
-- unsubscribe choice behind an unguessable token. Email goes only to host-verified addresses (TM-11).
CREATE TABLE widget_conversation_state (
  conversation_id   text PRIMARY KEY,
  workspace_id      text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  seen_at           timestamptz,
  notified_at       timestamptz,
  email_opt_out     boolean NOT NULL DEFAULT false,
  unsubscribe_token text NOT NULL UNIQUE CHECK (unsubscribe_token ~ '^[a-z2-7]{32}$'),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations (workspace_id, id) ON DELETE CASCADE
);

ALTER TABLE widget_conversation_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE widget_conversation_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON widget_conversation_state USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON widget_conversation_state FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
GRANT SELECT, INSERT, UPDATE ON widget_conversation_state TO tickzy_app;

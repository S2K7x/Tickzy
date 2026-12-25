-- 0035 Reply as user (T-306b, FR-2.4, ADR-056; threat model §6.2). A member who authorised Slack themselves: their own
-- user token (vault envelope), used only to post their own replies. Personal by RLS, like notification preferences:
-- every command only on your own row, so even the delivery worker (which runs as the reply's author) can never load
-- another member's token.
CREATE TABLE member_slack_accounts (
  id              text PRIMARY KEY CHECK (id LIKE 'msa\_%'),
  workspace_id    text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id         text NOT NULL,
  connection_id   text NOT NULL,
  slack_user_id   text NOT NULL CHECK (slack_user_id ~ '^[A-Z0-9]{2,40}$'),
  slack_name      text NOT NULL CHECK (length(slack_name) BETWEEN 1 AND 200),
  credentials_enc bytea NOT NULL,
  connected_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id),
  -- One Slack person is one member: two members cannot both speak as the same Slack account.
  UNIQUE (workspace_id, slack_user_id),
  FOREIGN KEY (workspace_id, user_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, connection_id) REFERENCES channel_connections (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX member_slack_accounts_connection_idx ON member_slack_accounts (workspace_id, connection_id);

ALTER TABLE member_slack_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_slack_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY member_slack_accounts_own ON member_slack_accounts
  USING (workspace_id = app_workspace_id() AND user_id = app_user_id())
  WITH CHECK (workspace_id = app_workspace_id() AND user_id = app_user_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON member_slack_accounts FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
GRANT SELECT, INSERT, DELETE ON member_slack_accounts TO tickzy_app;

-- Workspace-scoped (needs app.workspace_id): forget members' tokens when Slack is disconnected (no user ids: all of the
-- connection) or when Slack reports them revoked (only those connected before the event: a stale event must not undo a
-- newer authorisation). Deletes only, returns no secrets.
CREATE OR REPLACE FUNCTION forget_member_slack_accounts(p_connection_id text, p_slack_user_ids text[], p_before timestamptz)
  RETURNS TABLE (user_id text, slack_user_id text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
    DELETE FROM member_slack_accounts a
    WHERE a.workspace_id = app_workspace_id() AND a.connection_id = p_connection_id
      AND (p_slack_user_ids IS NULL OR a.slack_user_id = ANY (p_slack_user_ids))
      AND (p_before IS NULL OR a.connected_at <= p_before)
    RETURNING a.user_id, a.slack_user_id
  $$;
REVOKE ALL ON FUNCTION forget_member_slack_accounts(text, text[], timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION forget_member_slack_accounts(text, text[], timestamptz) TO tickzy_app;

-- A member who is deactivated, or whose role can no longer reply to customers, loses the token at once, whichever
-- code path changes the membership (removal is the foreign key's ON DELETE CASCADE).
CREATE OR REPLACE FUNCTION forget_member_slack_account_on_change()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  DELETE FROM member_slack_accounts WHERE workspace_id = NEW.workspace_id AND user_id = NEW.user_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION forget_member_slack_account_on_change() FROM PUBLIC;
CREATE TRIGGER memberships_forget_slack_account AFTER UPDATE OF status, role ON memberships
  FOR EACH ROW WHEN (NEW.status <> 'active' OR NEW.role NOT IN ('admin', 'agent'))
  EXECUTE FUNCTION forget_member_slack_account_on_change();

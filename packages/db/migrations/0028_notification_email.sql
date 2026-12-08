-- 0028 SLA notification emails (T-402b-3a, ADR-048). Each member chooses per workspace whether SLA warnings and
-- breaches are also emailed (default on, like the in-app bell). Personal by RLS: a member sees and changes only their
-- own row; the email worker runs as the recipient (app.user_id set), so it needs no wider access. Emails link to a
-- one-click unsubscribe that works without signing in: the 32-character random token is the capability, redeemed only
-- through notification_unsubscribe() (ADR-022 registry), which turns that one preference off and nothing else.
CREATE TABLE notification_preferences (
  workspace_id      text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id           text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_sla         boolean NOT NULL DEFAULT true,
  unsubscribe_token text NOT NULL UNIQUE CHECK (unsubscribe_token ~ '^[a-z2-7]{32}$'),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY notification_preferences_own ON notification_preferences
  USING (workspace_id = app_workspace_id() AND user_id = app_user_id())
  WITH CHECK (workspace_id = app_workspace_id() AND user_id = app_user_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON notification_preferences FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
-- The token never changes once issued; only the preference itself may.
GRANT SELECT, INSERT ON notification_preferences TO tickzy_app;
GRANT UPDATE (email_sla, updated_at) ON notification_preferences TO tickzy_app;

-- When a notification was emailed (the worker's claim: at most one email per notification).
ALTER TABLE notifications ADD COLUMN emailed_at timestamptz;
GRANT UPDATE (emailed_at) ON notifications TO tickzy_app;

-- Unsubscribe link (no sign-in): turns off SLA emails for the token's owner in that workspace. Returns whether the
-- token matched. Workspace and token must both match, so a token cannot be tried against other workspaces' rows.
CREATE OR REPLACE FUNCTION notification_unsubscribe(p_workspace_id text, p_token text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[a-z2-7]{32}$' THEN RETURN false; END IF;
  UPDATE notification_preferences SET email_sla = false, updated_at = now()
    WHERE workspace_id = p_workspace_id AND unsubscribe_token = p_token;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;
REVOKE ALL ON FUNCTION notification_unsubscribe(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notification_unsubscribe(text, text) TO tickzy_app;

-- 0039 personal data: erase one person, delete a workspace (T-608, NFR-4, ADR-064; threat model §9).

-- A workspace its admins asked to delete keeps working until `delete_after`; cancelling clears the three columns.
ALTER TABLE workspaces
  ADD COLUMN deletion_requested_at timestamptz,
  ADD COLUMN deletion_requested_by text,
  ADD COLUMN delete_after          timestamptz,
  ADD CONSTRAINT workspaces_deletion_check CHECK ((deletion_requested_at IS NULL) = (delete_after IS NULL));
CREATE INDEX workspaces_delete_after_idx ON workspaces (delete_after) WHERE delete_after IS NOT NULL;

-- The app role may no longer delete a workspace directly: only the function below does, and only once it is due.
REVOKE DELETE ON workspaces FROM tickzy_app;

-- What was erased, by id only (no personal data). Restoring a backup brings erased data back: this log says what must
-- be erased again (docs/operations/runbooks/restore.md). It outlives the workspace, so it has no foreign key. The app role
-- has no access to it; only the functions below write it.
CREATE TABLE erasure_log (
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('workspace', 'contact')),
  workspace_id  text NOT NULL,
  contact_id    text,
  erased_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'contact') = (contact_id IS NOT NULL))
);
ALTER TABLE erasure_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE erasure_log FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON erasure_log FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Erasing a person ends their chat sessions.
GRANT DELETE ON widget_visitors TO tickzy_app;

-- Workspace-scoped: logs the erasure of one of its contacts.
CREATE OR REPLACE FUNCTION log_contact_erasure(p_contact_id text)
  RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    INSERT INTO erasure_log (kind, workspace_id, contact_id)
    SELECT 'contact', c.workspace_id, c.id FROM contacts c WHERE c.id = p_contact_id AND c.workspace_id = app_workspace_id()
  $$;

-- Workspace-scoped: every title in the title-change history of these issues, also the ones the team typed: they name the
-- person as often as the first one does. (0037's redact_issue_title_history keeps the team's titles; Slack erasure uses it.)
CREATE OR REPLACE FUNCTION erase_issue_title_history(p_issue_ids text[])
  RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    WITH done AS (
      UPDATE issue_events SET data = jsonb_set(jsonb_set(data, '{changes,title,from}', '"(removed)"'::jsonb), '{changes,title,to}', '"(removed)"'::jsonb)
      WHERE workspace_id = app_workspace_id() AND issue_id = ANY (p_issue_ids) AND type = 'issue.updated' AND data #> '{changes,title}' IS NOT NULL
      RETURNING 1
    )
    SELECT count(*)::int FROM done
  $$;

-- Workspace-scoped: raw provider events that mention one of these keys (an email address, a Slack user id) anywhere in
-- their payload. Only handled events: one still waiting may carry somebody else's message, and goes with retention.
CREATE OR REPLACE FUNCTION erase_inbound_events_mentioning(p_keys text[])
  RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    WITH gone AS (
      DELETE FROM inbound_events e
      WHERE e.workspace_id = app_workspace_id() AND e.status IN ('processed', 'ignored', 'failed')
        AND EXISTS (SELECT 1 FROM unnest(p_keys) k WHERE length(k) >= 5 AND position(lower(k) IN lower(e.payload::text)) > 0)
      RETURNING 1
    )
    SELECT count(*)::int FROM gone
  $$;

-- Cross-tenant (ADR-022 registry): workspaces whose grace period is over. Ids only.
CREATE OR REPLACE FUNCTION workspace_deletions_due(p_limit integer)
  RETURNS TABLE (workspace_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT w.id FROM workspaces w WHERE w.delete_after <= now() ORDER BY w.delete_after LIMIT least(greatest(p_limit, 1), 100)
  $$;

-- Cross-tenant (ADR-022 registry): deletes one workspace, only if it is due; everything in it goes with it (foreign keys).
-- People who belonged to no other workspace lose their Tickzy account as well (sessions and sign-in identities included).
CREATE OR REPLACE FUNCTION delete_due_workspace(p_workspace_id text)
  RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
  DECLARE
    v_users  text[];
    v_emails text[];
  BEGIN
    PERFORM 1 FROM workspaces w WHERE w.id = p_workspace_id AND w.delete_after <= now() FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT array_agg(m.user_id) INTO v_users FROM memberships m WHERE m.workspace_id = p_workspace_id;
    DELETE FROM workspaces WHERE id = p_workspace_id;
    DELETE FROM metrics_dirty WHERE workspace_id = p_workspace_id;
    WITH gone AS (
      DELETE FROM users u WHERE u.id = ANY (v_users) AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
      RETURNING u.email
    )
    SELECT array_agg(lower(email)) INTO v_emails FROM gone;
    DELETE FROM login_tokens t WHERE lower(t.email) = ANY (v_emails);
    INSERT INTO erasure_log (kind, workspace_id) VALUES ('workspace', p_workspace_id);
    RETURN true;
  END
  $$;

REVOKE ALL ON FUNCTION log_contact_erasure(text), erase_issue_title_history(text[]), erase_inbound_events_mentioning(text[]), workspace_deletions_due(integer), delete_due_workspace(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION log_contact_erasure(text), erase_issue_title_history(text[]), erase_inbound_events_mentioning(text[]), workspace_deletions_due(integer), delete_due_workspace(text) TO tickzy_app;

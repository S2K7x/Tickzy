-- 0021 chat widget visitors (T-308a, ADR-043; threat model §6.5, TM-11). A visitor is one browser of one widget,
-- authenticated by a random token stored only as its SHA-256 hash. `external_user_id` is set only after the host's
-- signature (HMAC) was verified; anonymous visitors never get it.
CREATE TABLE widget_visitors (
  id                text PRIMARY KEY CHECK (id LIKE 'wv\_%'),
  workspace_id      text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  endpoint_id       text NOT NULL,
  token_hash        text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  external_user_id  text CHECK (external_user_id IS NULL OR length(external_user_id) BETWEEN 1 AND 200),
  contact_id        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_seen_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, endpoint_id) REFERENCES channel_endpoints (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, contact_id) REFERENCES contacts (workspace_id, id) ON DELETE SET NULL (contact_id)
);
CREATE UNIQUE INDEX widget_visitors_token_uniq ON widget_visitors (endpoint_id, token_hash);

ALTER TABLE widget_visitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE widget_visitors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON widget_visitors USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON widget_visitors FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
GRANT SELECT, INSERT, UPDATE ON widget_visitors TO tickzy_app;

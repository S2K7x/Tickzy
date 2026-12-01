-- 0018 custom sending domains (T-303b-1, ADR-037; threat model §6.3, TM-13). A workspace sends its email replies
-- from its own domain once Postmark has verified the DKIM record the customer added to DNS; until then (or without
-- one) replies come from the operator's sender. The domain is registered in the operator's Postmark account, so a
-- domain can belong to only one workspace (global unique index — a conflict is reported without revealing which
-- workspace holds it).
CREATE TABLE sending_domains (
  id                    text PRIMARY KEY CHECK (id LIKE 'sdm\_%'),
  workspace_id          text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  domain                text NOT NULL CHECK (domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' AND length(domain) <= 253),
  from_local_part       text NOT NULL DEFAULT 'support' CHECK (from_local_part ~ '^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?$'),
  provider_domain_id    bigint NOT NULL,
  dkim_host             text CHECK (dkim_host IS NULL OR length(dkim_host) <= 300),
  dkim_value            text CHECK (dkim_value IS NULL OR length(dkim_value) <= 2000),
  dkim_verified         boolean NOT NULL DEFAULT false,
  return_path_domain    text CHECK (return_path_domain IS NULL OR length(return_path_domain) <= 253),
  return_path_cname     text CHECK (return_path_cname IS NULL OR length(return_path_cname) <= 253),
  return_path_verified  boolean NOT NULL DEFAULT false,
  last_checked_at       timestamptz,
  verified_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX sending_domains_domain_uniq ON sending_domains (domain);
-- MVP: one sending domain per workspace.
CREATE UNIQUE INDEX sending_domains_workspace_uniq ON sending_domains (workspace_id);

ALTER TABLE sending_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE sending_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sending_domains USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
DO $$ BEGIN
  EXECUTE format('CREATE POLICY definer_owner_access ON sending_domains FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON sending_domains TO tickzy_app;

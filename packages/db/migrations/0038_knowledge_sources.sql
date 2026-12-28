-- 0038 Knowledge sources: websites (T-504a, FR-8.1, ADR-063; threat model §7, §8). What the AI may answer from: a source
-- is a website the team names, a document is one page of it, a chunk is a passage of a page. Search and embeddings come
-- with later migrations (pgvector is not needed yet).

CREATE TABLE knowledge_sources (
  id               text PRIMARY KEY CHECK (id LIKE 'kns\_%'),
  workspace_id     text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('website')),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- Where reading starts; it also sets the limits: same origin, at or below this path.
  url              text NOT NULL CHECK (length(url) <= 2000),
  -- 'internal': for the team only, never quoted to a customer. Kept here only, so a change applies to every passage at once.
  visibility       text NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'internal')),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'ready', 'failed')),
  -- The run that may write. A newer run or a deleted source ends an older one at its next page.
  sync_id          text NOT NULL,
  sync_changed_at  timestamptz NOT NULL DEFAULT now(),
  -- Why the last run failed as a whole (our code, never the site's text).
  error            text CHECK (length(error) <= 60),
  last_synced_at   timestamptz,
  -- Outcome of the last finished run: pages read and skipped, whether it reached the end, and the first problems.
  last_run         jsonb CHECK (pg_column_size(last_run) <= 65536),
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CONSTRAINT knowledge_sources_url_uniq UNIQUE (workspace_id, url)
);

CREATE TABLE knowledge_documents (
  id               text PRIMARY KEY CHECK (id LIKE 'knd\_%'),
  workspace_id     text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id        text NOT NULL,
  url              text NOT NULL CHECK (length(url) <= 2000),
  title            text NOT NULL CHECK (length(title) <= 300),
  content_hash     text NOT NULL,
  characters       integer NOT NULL CHECK (characters >= 0),
  -- The last run that read this page.
  sync_id          text NOT NULL,
  fetched_at       timestamptz NOT NULL DEFAULT now(),
  -- When its text last changed.
  changed_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, source_id, url),
  FOREIGN KEY (workspace_id, source_id) REFERENCES knowledge_sources (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE knowledge_chunks (
  id               text PRIMARY KEY CHECK (id LIKE 'knc\_%'),
  workspace_id     text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id      text NOT NULL,
  ordinal          integer NOT NULL CHECK (ordinal >= 0),
  -- The headings above the passage ("Install › Linux").
  heading          text NOT NULL DEFAULT '' CHECK (length(heading) <= 500),
  text             text NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  UNIQUE (workspace_id, document_id, ordinal),
  FOREIGN KEY (workspace_id, document_id) REFERENCES knowledge_documents (workspace_id, id) ON DELETE CASCADE
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['knowledge_sources', 'knowledge_documents', 'knowledge_chunks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id())', t);
    EXECUTE format('CREATE POLICY definer_owner_access ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_sources, knowledge_documents TO tickzy_app;
-- A passage is replaced, never edited.
GRANT SELECT, INSERT, DELETE ON knowledge_chunks TO tickzy_app;

-- 0036 LLM gateway (T-501a, FR-7.6, ADR-013, ADR-059; threat model §8). Per-workspace AI switches and monthly spend cap,
-- one row per model call (`ai_actions`: what ran, on which model, tokens, cost, outcome; never prompts or answers) and
-- the running totals the cap is checked against (`ai_usage_daily`). Money is whole nano-dollars: the smallest price in
-- use (cache reads, $0.01 per million tokens) is 10 per token, so sums are exact.

-- No row = AI off. Turning it on is an admin's decision: customer messages then go to the AI provider.
CREATE TABLE ai_settings (
  workspace_id       text PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled            boolean NOT NULL DEFAULT false,
  triage_enabled     boolean NOT NULL DEFAULT true,
  summary_enabled    boolean NOT NULL DEFAULT true,
  draft_enabled      boolean NOT NULL DEFAULT true,
  monthly_cap_cents  integer NOT NULL DEFAULT 2000 CHECK (monthly_cap_cents >= 0),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_actions (
  id                  text PRIMARY KEY CHECK (id LIKE 'aia\_%'),
  workspace_id        text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  issue_id            text,
  route               text NOT NULL CHECK (route IN ('triage', 'summary', 'draft')),
  -- The member who asked for it; NULL = automatic.
  requested_by        text,
  provider            text NOT NULL,
  model               text NOT NULL,
  -- Ids of the records whose content was sent (messages, articles), never the content.
  input_refs          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(input_refs) <= 200),
  status              text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'refused', 'invalid_output', 'failed')),
  error_code          text CHECK (length(error_code) <= 60),
  input_tokens        integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens       integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  -- Worst case while running; the real cost once known. Already part of ai_usage_daily from the start.
  cost_nano_usd       bigint NOT NULL CHECK (cost_nano_usd >= 0),
  latency_ms          integer,
  -- The UTC day the cost was booked on.
  day                 date NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, issue_id) REFERENCES issues (workspace_id, id) ON DELETE SET NULL (issue_id)
);
CREATE INDEX ai_actions_issue_idx ON ai_actions (workspace_id, issue_id, created_at) WHERE issue_id IS NOT NULL;

CREATE TABLE ai_usage_daily (
  workspace_id   text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day            date NOT NULL,
  route          text NOT NULL,
  calls          integer NOT NULL DEFAULT 0,
  input_tokens   bigint NOT NULL DEFAULT 0,
  output_tokens  bigint NOT NULL DEFAULT 0,
  cost_nano_usd  bigint NOT NULL DEFAULT 0 CHECK (cost_nano_usd >= 0),
  PRIMARY KEY (workspace_id, day, route)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ai_settings', 'ai_actions', 'ai_usage_daily'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id())', t);
    EXECUTE format('CREATE POLICY definer_owner_access ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON ai_settings, ai_usage_daily TO tickzy_app;
GRANT SELECT, INSERT ON ai_actions TO tickzy_app;
-- The log is a record: only the outcome of a call can be filled in.
GRANT UPDATE (status, error_code, model, input_tokens, output_tokens, cost_nano_usd, latency_ms) ON ai_actions TO tickzy_app;

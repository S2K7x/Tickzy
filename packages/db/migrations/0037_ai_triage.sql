-- 0037 AI triage (T-502a, FR-7.1, ADR-060; threat model §8). The answer of a call is kept with its log row, so people can
-- see what the AI said and what was applied. It is derived from customer messages: it goes when they are erased (ADR-044).
ALTER TABLE ai_actions
  ADD COLUMN result            jsonb CHECK (jsonb_typeof(result) = 'object'),
  -- The run was caused by somebody we cannot identify (unverified email, anonymous chat): they share a small daily limit.
  ADD COLUMN untrusted_sender  boolean NOT NULL DEFAULT false;
GRANT UPDATE (result) ON ai_actions TO tickzy_app;

-- Automatic runs of a day (the daily limits, checked before every automatic call).
CREATE INDEX ai_actions_automatic_idx ON ai_actions (workspace_id, day) WHERE requested_by IS NULL;
-- The product areas a workspace uses: triage picks one of them.
CREATE INDEX issues_product_area_idx ON issues (workspace_id, product_area) WHERE product_area IS NOT NULL;

-- A title written by the AI comes from the customer's words, so erasing Slack data removes it from the history as well.
-- Titles written by the team stay, as before (0024).
CREATE OR REPLACE FUNCTION redact_issue_title_history(p_issue_ids text[])
  RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    WITH done AS (
      UPDATE issue_events SET data = jsonb_set(
        CASE WHEN actor_type = 'ai' THEN jsonb_set(data, '{changes,title,to}', '"(removed)"'::jsonb) ELSE data END,
        '{changes,title,from}', '"(removed)"'::jsonb)
      WHERE workspace_id = app_workspace_id() AND issue_id = ANY (p_issue_ids) AND type = 'issue.updated'
        AND data #> '{changes,title,from}' IS NOT NULL
      RETURNING 1
    )
    SELECT count(*)::int FROM done
  $$;

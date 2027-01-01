-- 0042: the Overview's 14-day series reads the recent messages, not every message there is (T-605 load test, ADR-066).
-- issues have the same index since 0032.
CREATE INDEX messages_ws_created_idx ON messages (workspace_id, created_at);

-- A search that matches more issues than the limit kept the issues with the smallest ids, i.e. the oldest: recent ones
-- were never found. Now the best matches are kept, newest first among equals. Owner and grants stay as in 0010.
CREATE OR REPLACE FUNCTION search_message_hits(p_query text, p_internal_only boolean, p_contacts text[], p_users text[], p_limit int)
  RETURNS TABLE (issue_id text, message_id text, rank real)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    WITH q AS (SELECT websearch_to_tsquery('simple', p_query) AS q),
    hits AS (
      SELECT m.issue_id, m.id, ts_rank(m.search, q.q) AS rank, m.created_at
      FROM messages m, q
      WHERE m.workspace_id = app_workspace_id()            -- explicit tenant filter (no RLS here)
        AND m.search @@ q.q
        AND m.issue_id IS NOT NULL AND m.deleted_at IS NULL
        AND (NOT p_internal_only OR m.visibility = 'internal')
        AND (p_contacts IS NULL AND p_users IS NULL
             OR (m.author_type = 'contact' AND m.author_id = ANY (p_contacts))
             OR (m.author_type = 'member' AND m.author_id = ANY (p_users)))
    ),
    best AS (SELECT DISTINCT ON (h.issue_id) h.issue_id, h.id, h.rank, h.created_at FROM hits h ORDER BY h.issue_id, h.rank DESC, h.created_at DESC)
    SELECT b.issue_id, b.id, b.rank FROM best b ORDER BY b.rank DESC, b.created_at DESC
    LIMIT greatest(1, least(p_limit, 5000))
  $$;

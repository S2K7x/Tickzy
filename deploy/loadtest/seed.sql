-- A busy workspace for the load test: psql -v ws=<workspace> -v issues=20000. Five messages per issue. Forty topics: a word that is
-- searched for is in 1 of 40 messages (2500), which is still a very common word.
\set ON_ERROR_STOP on
\set words 'string_to_array(''signature timeout refund latency billing csv sso webhook export invoice login dashboard permission password import report filter chart upload download token session email domain contract seat upgrade plan currency tax language timezone calendar reminder mobile printer archive backup template shortcut'', '' '')'
SET session_replication_role = replica; -- no triggers: the metrics below are marked at once
INSERT INTO issues (id, workspace_id, number, title, status_category, status_id, priority, channel_kind, created_at, updated_at)
SELECT 'iss_' || gen_ulid(), :'ws', 1000 + g, initcap((:words)[1 + g % 40]) || ' problem number ' || g, s.category, s.id,
       (ARRAY['urgent', 'high', 'normal', 'low'])[1 + g % 4], (ARRAY['email', 'slack', 'widget'])[1 + g % 3], now() - (g * 6 || ' minutes')::interval, now() - (g * 6 || ' minutes')::interval
FROM generate_series(1, :issues) g
JOIN LATERAL (SELECT id, category FROM statuses WHERE workspace_id = :'ws' AND is_default ORDER BY position LIMIT 1 OFFSET g % 6) s ON true;
INSERT INTO conversations (id, workspace_id, channel_kind) SELECT 'cnv_' || substr(id, 5), workspace_id, channel_kind FROM issues WHERE workspace_id = :'ws' AND number > 1000;
INSERT INTO messages (id, workspace_id, conversation_id, issue_id, direction, visibility, author_type, body_text, source, delivery_state, created_at)
SELECT 'msg_' || gen_ulid(), :'ws', 'cnv_' || substr(i.id, 5), i.id, CASE WHEN m % 2 = 1 THEN 'in' ELSE 'out' END, 'public', CASE WHEN m % 2 = 1 THEN 'contact' ELSE 'member' END,
       'The ' || (:words)[1 + (i.number * 7 + m * 11) % 40] || ' case ' || md5(i.id || m) || ' happens since the last release, can you have a look at it?',
       i.channel_kind, CASE WHEN m % 2 = 1 THEN 'received' ELSE 'sent' END, i.created_at + (m || ' minutes')::interval
FROM issues i, generate_series(1, 5) m WHERE i.workspace_id = :'ws' AND i.number > 1000;
UPDATE workspace_counters SET value = 1000 + :issues WHERE workspace_id = :'ws' AND name = 'issue';
RESET session_replication_role;
ANALYZE;

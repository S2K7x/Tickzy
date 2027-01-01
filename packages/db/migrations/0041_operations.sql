-- 0041 operations (T-605, ADR-066): what the service monitor measures. Counts and ages only, across workspaces, never content.

-- The worker writes its row every 30 seconds, the daily backup once it is stored; the web process notices when either stops.
CREATE TABLE ops_heartbeats (
  process  text PRIMARY KEY CHECK (process IN ('worker', 'backup')),
  seen_at  timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON ops_heartbeats TO tickzy_app;

CREATE INDEX messages_failed_delivery_idx ON messages (created_at) WHERE delivery_state = 'failed';
CREATE INDEX inbound_events_open_idx ON inbound_events (received_at) WHERE status IN ('received', 'failed');

CREATE OR REPLACE FUNCTION ops_health()
  RETURNS TABLE (signal text, value double precision)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT 'worker_silent_seconds', coalesce(extract(epoch FROM now() - (SELECT max(seen_at) FROM ops_heartbeats WHERE process = 'worker')), 0)::float8
    -- 0 until the first backup of this database: the release checklist covers that one.
    UNION ALL SELECT 'backup_age_seconds', coalesce(extract(epoch FROM now() - (SELECT max(seen_at) FROM ops_heartbeats WHERE process = 'backup')), 0)::float8
    UNION ALL SELECT 'outbox_oldest_seconds', coalesce(extract(epoch FROM now() - (SELECT min(created_at) FROM outbox WHERE published_at IS NULL)), 0)::float8
    UNION ALL SELECT 'inbound_oldest_seconds', coalesce(extract(epoch FROM now() - (SELECT min(received_at) FROM inbound_events WHERE status = 'received')), 0)::float8
    UNION ALL SELECT 'inbound_failed_last_hour', (SELECT count(*) FROM inbound_events WHERE status = 'failed' AND received_at > now() - interval '1 hour')::float8
    UNION ALL SELECT 'delivery_oldest_seconds', coalesce(extract(epoch FROM now() - (SELECT min(created_at) FROM messages WHERE delivery_state = 'pending')), 0)::float8
    UNION ALL SELECT 'delivery_failed_last_hour', (SELECT count(*) FROM messages WHERE delivery_state = 'failed' AND created_at > now() - interval '1 hour')::float8
    UNION ALL SELECT 'sla_overdue_seconds', coalesce(extract(epoch FROM now() - (SELECT min(due_at) FROM sla_targets WHERE state = 'running' AND due_at < now())), 0)::float8
  $$;
REVOKE ALL ON FUNCTION ops_health() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_health() TO tickzy_app;

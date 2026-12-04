-- 0020 (T-305b-1, ADR-042): find a stored Slack message event by channel + ts (emoji mode ingests the reacted message
-- from the event stored when it arrived, instead of calling Slack's rate-limited history API).
CREATE INDEX inbound_events_slack_message_idx ON inbound_events (workspace_id, (payload->'event'->>'channel'), (payload->'event'->>'ts'))
  WHERE channel = 'slack';

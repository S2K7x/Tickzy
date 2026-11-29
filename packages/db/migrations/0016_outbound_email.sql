-- 0016 outbound email (T-303a, ADR-034).
-- messages.provider_message_id: the delivery provider's id for a message we sent (Postmark MessageID). Bounce, delivery
-- and spam-complaint webhooks identify messages only by it, so it is indexed and resolvable before the tenant is known.
ALTER TABLE messages ADD COLUMN provider_message_id text CHECK (provider_message_id IS NULL OR length(provider_message_id) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX messages_provider_id_uniq ON messages (source, provider_message_id) WHERE provider_message_id IS NOT NULL;

-- Tenant routing for provider delivery events (ADR-022 registry, ADR-031 owner policy). Returns only the workspace.
CREATE OR REPLACE FUNCTION ingest_route_provider_message(p_source text, p_provider_message_id text)
  RETURNS TABLE (workspace_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT m.workspace_id FROM messages m
    WHERE m.provider_message_id = p_provider_message_id AND m.direction = 'out'
      AND m.source IN ('ui', 'api') AND p_source = 'email'
    LIMIT 1
  $$;
REVOKE ALL ON FUNCTION ingest_route_provider_message(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ingest_route_provider_message(text, text) TO tickzy_app;

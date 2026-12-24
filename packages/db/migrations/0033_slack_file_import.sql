-- 0033 Slack file import (T-305b-2b, ADR-036 amendment, threat model §6.2/§6.3).
-- A file shared in Slack is recorded with its message as `importing` (no bytes yet); a worker job downloads it into
-- object storage and it continues as `pending` (virus scan), `unscanned` or `not_stored`.

ALTER TABLE attachments
  ADD COLUMN provider_file_id text CHECK (provider_file_id IS NULL OR length(provider_file_id) BETWEEN 1 AND 100);
ALTER TABLE attachments DROP CONSTRAINT attachments_scan_state_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_scan_state_check
  CHECK (scan_state IN ('importing', 'pending', 'clean', 'infected', 'error', 'unscanned', 'not_stored'));
ALTER TABLE attachments DROP CONSTRAINT attachments_stored_has_key;
ALTER TABLE attachments ADD CONSTRAINT attachments_stored_has_key CHECK ((scan_state IN ('not_stored', 'importing')) = (object_key IS NULL));
ALTER TABLE attachments ADD CONSTRAINT attachments_importing_has_source CHECK (scan_state <> 'importing' OR provider_file_id IS NOT NULL);

-- A message deleted in Slack, or a Slack workspace being erased (ADR-044), takes its files with it. RLS still applies.
GRANT DELETE ON attachments TO tickzy_app;

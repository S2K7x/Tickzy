-- 0017 attachment import (T-302b-2, ADR-036; threat model §6.3, SEC-14). Expands the `attachments` table from 0008
-- (never written so far) for real files: the bytes live in object storage under object_key (never in Postgres); a
-- file is downloadable only once scanned clean (or 'unscanned' in development). Sender-declared metadata (`mime`,
-- `filename`) is untrusted: detected_type is sniffed from the bytes by the scan job.
ALTER TABLE attachments ALTER COLUMN object_key DROP NOT NULL;
ALTER TABLE attachments ADD CONSTRAINT attachments_object_key_len CHECK (object_key IS NULL OR length(object_key) <= 400);
ALTER TABLE attachments ADD CONSTRAINT attachments_mime_len CHECK (length(mime) <= 100);
ALTER TABLE attachments
  ADD COLUMN position      integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 999),
  ADD COLUMN detected_type text CHECK (detected_type IS NULL OR length(detected_type) <= 100),
  ADD COLUMN content_id    text CHECK (content_id IS NULL OR length(content_id) <= 200),
  ADD COLUMN inline        boolean NOT NULL DEFAULT false,
  ADD COLUMN sha256        text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN scan_detail   text CHECK (scan_detail IS NULL OR length(scan_detail) <= 300),
  ADD COLUMN scanned_at    timestamptz;
ALTER TABLE attachments DROP CONSTRAINT attachments_scan_state_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_scan_state_check
  CHECK (scan_state IN ('pending', 'clean', 'infected', 'error', 'unscanned', 'not_stored'));
-- A file that is not stored has no key; a stored one always has one.
ALTER TABLE attachments ADD CONSTRAINT attachments_stored_has_key CHECK ((scan_state = 'not_stored') = (object_key IS NULL));
ALTER TABLE attachments ADD CONSTRAINT attachments_position_uniq UNIQUE (workspace_id, message_id, position);

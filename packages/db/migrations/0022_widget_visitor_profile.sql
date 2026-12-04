-- 0022 (T-308b, ADR-043): the name and email the host's backend vouches for, kept on HMAC-verified visitors only, so a
-- first conversation creates a contact with them (0021 dropped them when no contact existed yet). Anonymous visitors
-- never get these (TM-11); what they type stays unverified message metadata. Expand-only.
ALTER TABLE widget_visitors
  ADD COLUMN verified_email text CHECK (verified_email IS NULL OR (external_user_id IS NOT NULL AND length(verified_email) <= 320)),
  ADD COLUMN display_name text CHECK (display_name IS NULL OR (external_user_id IS NOT NULL AND length(display_name) BETWEEN 1 AND 100));

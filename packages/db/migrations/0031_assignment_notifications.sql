-- 0031 "Assigned to you" notifications (T-404c, FR-3.4, ADR-051). A third notification type on the ADR-047 rows; the
-- email (ADR-048) and Slack (ADR-049) deliveries and their claims apply unchanged. Expand only: existing rows keep
-- their types, so the constraint is replaced in one step.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN ('sla.warning', 'sla.breached', 'issue.assigned'));

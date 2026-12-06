-- 0026 SLA in the inbox (T-402b-1): saved views may use the Breaching system view and the SLA-due sort.
-- Widening CHECK constraints only (expand): every existing row stays valid.

ALTER TABLE saved_views DROP CONSTRAINT saved_views_base_check;
ALTER TABLE saved_views ADD CONSTRAINT saved_views_base_check
  CHECK (base IN ('open', 'on-us', 'on-customer', 'mine', 'unassigned', 'breaching', 'done'));
ALTER TABLE saved_views DROP CONSTRAINT saved_views_sort_check;
ALTER TABLE saved_views ADD CONSTRAINT saved_views_sort_check
  CHECK (sort IN ('updated', 'newest', 'oldest', 'priority', 'sla'));

-- (Running targets of an issue are found through sla_targets_one_open (issue_id, metric); no new index needed.)

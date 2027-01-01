-- 0040 (T-606, ADR-065): `/readyz` compares the migrations this release needs with the ones that were applied.
-- Names and checksums of public files only.
GRANT SELECT ON _migrations TO tickzy_app;

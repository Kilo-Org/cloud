-- spend_alert_hourly and idx_microdollar_usage_created_at_rollup are still
-- used by the currently serving release. Retiring them must wait for a
-- follow-up migration after the release that stops querying them is promoted.
SELECT 1;

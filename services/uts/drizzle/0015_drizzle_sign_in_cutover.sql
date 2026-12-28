SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Worker inserts now record sign-ins in their transaction. Owner routines still need their
-- triggers for mixed deployments and rollback; they run as uts_owner, not as the caller.
CREATE OR REPLACE TRIGGER browser_sessions_record_sign_in
  AFTER INSERT ON uts.browser_sessions FOR EACH ROW
  WHEN (NEW.token_hash IS NOT NULL AND current_user NOT IN ('uts_app', 'uts_app_a', 'uts_app_b'))
  EXECUTE FUNCTION uts.record_browser_sign_in();
--> statement-breakpoint

CREATE OR REPLACE TRIGGER refresh_grants_record_sign_in
  AFTER INSERT ON uts.refresh_grants FOR EACH ROW
  WHEN (NEW.parent_grant_id IS NULL AND current_user NOT IN ('uts_app', 'uts_app_a', 'uts_app_b'))
  EXECUTE FUNCTION uts.record_device_sign_in();

-- The UTS migrator (services/uts/scripts/migrator.ts) wraps every migration in BEGIN/COMMIT and
-- rejects transaction control in migration SQL, with no non-transactional escape hatch, so
-- CREATE INDEX CONCURRENTLY cannot run here (PostgreSQL refuses it inside a transaction block).
-- uts.subject_operations retention is bounded to 7 days, so the plain build's SHARE lock window
-- is short; IF NOT EXISTS keeps a retry (or an operator pre-built index) from failing the run.
CREATE INDEX IF NOT EXISTS "subject_operations_target_source_version_idx" ON "uts"."subject_operations" USING btree ("target","source_version");

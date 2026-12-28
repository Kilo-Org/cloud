-- 0418's fence objects are hand-written here: Drizzle tracks tables, not triggers or functions.
-- Each transaction locks at most one busy table, so no lock cycle with live traffic can form.
-- lock_timeout makes the migration fail fast instead of queueing writes behind it.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP TRIGGER IF EXISTS "uts_guided_subject_write_fence" ON "user_auth_provider";--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP FUNCTION IF EXISTS public.uts_guard_legacy_subject_owner();--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP FUNCTION IF EXISTS public.uts_guided_subject_digest(text, text);--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP TABLE IF EXISTS "uts_guided_subject_reservations" CASCADE;

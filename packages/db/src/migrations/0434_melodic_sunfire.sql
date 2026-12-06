SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP TRIGGER IF EXISTS "uts_guided_subject_write_fence" ON "user_auth_provider";--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
DROP FUNCTION IF EXISTS public.uts_guard_legacy_subject_owner();--> statement-breakpoint
DROP FUNCTION IF EXISTS public.uts_guided_subject_digest(text, text);--> statement-breakpoint
DROP TABLE IF EXISTS "uts_guided_subject_reservations" CASCADE;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;

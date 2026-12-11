SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
ALTER TABLE "app_shell_handoff_tokens" ADD COLUMN "uts_session_id" text;

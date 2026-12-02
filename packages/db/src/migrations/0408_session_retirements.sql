SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
CREATE TABLE "cli_session_retirements" (
	"session_id" text PRIMARY KEY NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);

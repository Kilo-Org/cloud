CREATE TABLE "cli_session_retirements" (
	"kilo_user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erase_root_session_id" text NOT NULL,
	"erase_after" timestamp with time zone,
	CONSTRAINT "cli_session_retirements_kilo_user_id_session_id_pk" PRIMARY KEY("kilo_user_id","session_id")
);
--> statement-breakpoint
CREATE INDEX "cli_session_retirements_pending_tree" ON "cli_session_retirements" USING btree ("kilo_user_id","erase_root_session_id","session_id") WHERE "cli_session_retirements"."erase_after" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "cli_session_retirements_pending_due" ON "cli_session_retirements" USING btree ("erase_after","kilo_user_id","session_id") WHERE "cli_session_retirements"."erase_after" IS NOT NULL;
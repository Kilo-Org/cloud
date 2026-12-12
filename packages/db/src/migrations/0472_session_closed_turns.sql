CREATE TABLE "session_closed_turns" (
	"session_id" text NOT NULL,
	"kilo_user_id" text NOT NULL,
	"turn_message_id" text NOT NULL,
	"organization_id" uuid,
	"closed_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"requested_model" jsonb,
	"auto" boolean,
	"continuation_message_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_closed_turns_session_id_kilo_user_id_turn_message_id_pk" PRIMARY KEY("session_id","kilo_user_id","turn_message_id"),
	CONSTRAINT "session_closed_turns_reason_check" CHECK ("session_closed_turns"."reason" IN ('completed', 'error', 'interrupted', 'superseded'))
);
--> statement-breakpoint
ALTER TABLE "session_closed_turns" ADD CONSTRAINT "session_closed_turns_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_closed_turns" ADD CONSTRAINT "session_closed_turns_session_fk" FOREIGN KEY ("session_id","kilo_user_id") REFERENCES "public"."cli_sessions_v2"("session_id","kilo_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_session_closed_turns_org_closed_at" ON "session_closed_turns" USING btree ("organization_id","closed_at");
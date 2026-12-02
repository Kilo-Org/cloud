CREATE SEQUENCE "public"."cli_session_live_authority_generations_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "public"."cli_session_live_lineage_revisions_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "public"."cli_session_live_owner_generations_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "public"."cli_session_live_owner_incarnations_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "cli_session_live_owners" (
	"kilo_user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"incarnation" bigint DEFAULT nextval('cli_session_live_owner_incarnations_seq') NOT NULL,
	"organization_id" uuid,
	"authority_generation" bigint DEFAULT nextval('cli_session_live_authority_generations_seq') NOT NULL,
	"lineage_revision" bigint DEFAULT nextval('cli_session_live_lineage_revisions_seq') NOT NULL,
	"lineage_parent_session_id" text,
	"lineage_scope_id" text,
	"lineage_worktree_id" text,
	"socket_family" text NOT NULL,
	"connection_incarnation" text NOT NULL,
	"owner_generation" bigint DEFAULT nextval('cli_session_live_owner_generations_seq') NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "cli_session_live_owners_kilo_user_id_session_id_pk" PRIMARY KEY("kilo_user_id","session_id")
);
--> statement-breakpoint
ALTER TABLE "cli_session_live_owners" ADD CONSTRAINT "cli_session_live_owners_session_fk" FOREIGN KEY ("session_id","kilo_user_id") REFERENCES "public"."cli_sessions_v2"("session_id","kilo_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_cli_session_live_owners_user_tenant" ON "cli_session_live_owners" USING btree ("kilo_user_id","organization_id");
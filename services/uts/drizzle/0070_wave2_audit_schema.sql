DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE
        "uts"."network_email_start_attestations",
        "uts"."sign_in_flows",
        "uts"."third_party_grant_families",
        "uts"."workflow_grants",
        "uts"."browser_sessions",
        "uts"."sign_in_signup_ja4"
      IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      attempt := attempt + 1;
      IF attempt >= 60 THEN
        RAISE EXCEPTION 'could not acquire ACCESS EXCLUSIVE locks for wave2_audit_schema'
          USING ERRCODE = '55P03';
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE TABLE "uts"."play_decode_budget" (
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"day" date NOT NULL,
	"decodes" integer NOT NULL,
	CONSTRAINT "play_decode_budget_pkey" PRIMARY KEY("scope","key","day"),
	CONSTRAINT "play_decode_budget_decodes_check" CHECK ((decodes > 0)),
	CONSTRAINT "play_decode_budget_key_check" CHECK ((((scope = 'account'::text) AND ((length(key) >= 1) AND (length(key) <= 255))) OR ((scope = 'project'::text) AND (key = 'exchange'::text))))
);
--> statement-breakpoint
CREATE TABLE "uts"."workspace_sidebar_grant_revocations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"parent_binding" jsonb NOT NULL,
	CONSTRAINT "workspace_sidebar_grant_revocations_parent_binding_check" CHECK ((jsonb_typeof(parent_binding) = 'object'::text)),
	CONSTRAINT "sidebar_revocation_binding_coherent" CHECK (((((parent_binding ->> 'grantId'::text) = (id)::text) AND (jsonb_typeof((parent_binding -> 'authorizationId'::text)) = 'string'::text) AND (jsonb_typeof((parent_binding -> 'ownerId'::text)) = 'string'::text)) IS TRUE))
);
--> statement-breakpoint
ALTER TABLE "uts"."browser_sessions" ADD COLUMN "handle_step_up_purpose" text;--> statement-breakpoint
ALTER TABLE "uts"."network_email_start_attestations" ADD COLUMN "day_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "uts"."network_email_start_attestations" ADD COLUMN "day_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD COLUMN "exchange_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_signup_ja4" ADD COLUMN "consumed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "uts"."third_party_grant_families" ADD COLUMN "sso_organization_id" text;--> statement-breakpoint
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "sso_connection_id" text;--> statement-breakpoint
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "sso_organization_id" text;--> statement-breakpoint
CREATE INDEX "play_decode_budget_day_idx" ON "uts"."play_decode_budget" USING btree ("day");
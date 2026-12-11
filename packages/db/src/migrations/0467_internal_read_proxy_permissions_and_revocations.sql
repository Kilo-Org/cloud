CREATE TABLE "internal_read_proxy_revocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"target_generation" integer NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "kilocode_users" ADD COLUMN "can_use_internal_read_proxy" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "kilocode_users" ADD COLUMN "internal_read_proxy_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "IDX_internal_read_proxy_revocations_delivered_at_created_at" ON "internal_read_proxy_revocations" USING btree ("delivered_at","created_at");--> statement-breakpoint
CREATE INDEX "IDX_internal_read_proxy_revocations_user_id" ON "internal_read_proxy_revocations" USING btree ("user_id");
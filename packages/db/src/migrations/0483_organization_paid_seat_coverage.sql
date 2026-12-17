CREATE TABLE "organization_paid_seat_coverage" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"subscription_stripe_id" text NOT NULL,
	"invoice_stripe_id" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"paid_seat_quantity" integer NOT NULL,
	"net_paid_amount_cents" integer NOT NULL,
	"subscription_status" text NOT NULL,
	"status" text NOT NULL,
	"stripe_event_version" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "UQ_organization_paid_seat_coverage_invoice" UNIQUE("invoice_stripe_id"),
	CONSTRAINT "CHK_organization_paid_seat_coverage_status" CHECK ("organization_paid_seat_coverage"."status" IN ('active', 'revoked'))
);
--> statement-breakpoint
ALTER TABLE "organization_paid_seat_coverage" ADD CONSTRAINT "organization_paid_seat_coverage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_organization_paid_seat_coverage_org_subscription" ON "organization_paid_seat_coverage" USING btree ("organization_id","subscription_stripe_id");--> statement-breakpoint
CREATE INDEX "IDX_organization_paid_seat_coverage_subscription_version" ON "organization_paid_seat_coverage" USING btree ("subscription_stripe_id","stripe_event_version");--> statement-breakpoint
CREATE INDEX "IDX_organization_paid_seat_coverage_lookup" ON "organization_paid_seat_coverage" USING btree ("organization_id","status","period_start","period_end");
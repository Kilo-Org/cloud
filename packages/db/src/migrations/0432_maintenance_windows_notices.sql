CREATE TABLE "maintenance_window_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"window_id" uuid NOT NULL,
	"organization_id" uuid,
	"kind" text NOT NULL,
	"recipient" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"failed_reason" text
);
--> statement-breakpoint
CREATE TABLE "maintenance_windows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"affected_services" text[] NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"notice_lead_hours" integer DEFAULT 72 NOT NULL,
	"audience" text DEFAULT 'all' NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	"notices_completed_at" timestamp with time zone,
	"cancellations_completed_at" timestamp with time zone,
	CONSTRAINT "maintenance_windows_window_order_check" CHECK ("maintenance_windows"."ends_at" > "maintenance_windows"."starts_at"),
	CONSTRAINT "maintenance_windows_notice_lead_hours_check" CHECK ("maintenance_windows"."notice_lead_hours" >= 0),
	CONSTRAINT "maintenance_windows_audience_check" CHECK ("maintenance_windows"."audience" IN ('all', 'enterprise')),
	CONSTRAINT "maintenance_windows_status_check" CHECK ("maintenance_windows"."status" IN ('scheduled', 'cancelled', 'completed'))
);
--> statement-breakpoint
ALTER TABLE "maintenance_window_notifications" ADD CONSTRAINT "maintenance_window_notifications_window_id_maintenance_windows_id_fk" FOREIGN KEY ("window_id") REFERENCES "public"."maintenance_windows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_window_notifications" ADD CONSTRAINT "maintenance_window_notifications_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_windows" ADD CONSTRAINT "maintenance_windows_created_by_kilocode_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."kilocode_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_maintenance_window_notifications_window_kind_recipient" ON "maintenance_window_notifications" USING btree ("window_id","kind","recipient");--> statement-breakpoint
CREATE INDEX "IDX_maintenance_windows_status_starts_at" ON "maintenance_windows" USING btree ("status","starts_at");
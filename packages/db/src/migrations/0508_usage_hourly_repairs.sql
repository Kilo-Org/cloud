CREATE TABLE "usage_hourly_late_arrivals" (
	"hour" timestamp with time zone NOT NULL,
	"claim_id" uuid
);
--> statement-breakpoint
CREATE INDEX "IDX_usage_hourly_late_arrivals_hour" ON "usage_hourly_late_arrivals" USING btree ("hour");
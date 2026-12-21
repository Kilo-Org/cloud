CREATE TABLE "device_session_realtime_closes" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"kilo_user_id" text NOT NULL,
	"device_session_id" uuid,
	"receiver" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "device_session_realtime_closes_receiver_check" CHECK ("device_session_realtime_closes"."receiver" IN ('session-ingest', 'event-service')),
	CONSTRAINT "device_session_realtime_closes_status_check" CHECK ("device_session_realtime_closes"."status" IN ('pending', 'sending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_device_session_realtime_closes_active_close" ON "device_session_realtime_closes" USING btree ("receiver","kilo_user_id",coalesce("device_session_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "device_session_realtime_closes"."status" IN ('pending', 'sending');--> statement-breakpoint
CREATE INDEX "IDX_device_session_realtime_closes_status_next_attempt_at" ON "device_session_realtime_closes" USING btree ("status","next_attempt_at");
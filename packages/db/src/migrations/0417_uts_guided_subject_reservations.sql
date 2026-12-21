CREATE TABLE "uts_guided_subject_reservations" (
	"subject_digest" text PRIMARY KEY NOT NULL,
	"kilo_user_id" text,
	"attempt_id" uuid,
	"dispatch_replayed" boolean DEFAULT false NOT NULL,
	"confirmed_at" timestamp with time zone,
	"quarantined_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "idx_uts_guided_subject_reservations_user" ON "uts_guided_subject_reservations" USING btree ("kilo_user_id");
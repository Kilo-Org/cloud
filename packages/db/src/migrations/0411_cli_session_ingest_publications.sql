CREATE TABLE "cli_session_ingest_publications" (
	"session_id" text NOT NULL,
	"kilo_user_id" text NOT NULL,
	"publication_id" uuid NOT NULL,
	"organization_id" uuid,
	"manifest_sha256" text NOT NULL,
	CONSTRAINT "cli_session_ingest_publications_session_id_kilo_user_id_pk" PRIMARY KEY("session_id","kilo_user_id")
);
--> statement-breakpoint
ALTER TABLE "cli_session_ingest_publications" ADD CONSTRAINT "cli_session_ingest_publications_session_fk" FOREIGN KEY ("session_id","kilo_user_id") REFERENCES "public"."cli_sessions_v2"("session_id","kilo_user_id") ON DELETE cascade ON UPDATE no action;
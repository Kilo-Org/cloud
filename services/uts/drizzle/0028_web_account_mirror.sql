CREATE TABLE "uts"."web_account_mirrors" (
	"subject" text PRIMARY KEY NOT NULL,
	"source_version" bigint NOT NULL,
	"snapshot_hash" "bytea" NOT NULL,
	"deleted" boolean NOT NULL,
	"feed_entries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "web_account_mirrors_subject_check" CHECK (length("uts"."web_account_mirrors"."subject") BETWEEN 1 AND 255),
	CONSTRAINT "web_account_mirrors_version_check" CHECK ("uts"."web_account_mirrors"."source_version" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "web_account_mirrors_hash_check" CHECK (octet_length("uts"."web_account_mirrors"."snapshot_hash") = 32)
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (source_version, snapshot_hash, deleted, feed_entries)
  ON uts.web_account_mirrors TO uts_app;

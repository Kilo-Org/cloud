CREATE TABLE "uts"."web_invalidation_floors" (
	"subject" text PRIMARY KEY NOT NULL,
	"source_version" bigint NOT NULL,
	CONSTRAINT "web_invalidation_floors_version_check" CHECK ("uts"."web_invalidation_floors"."source_version" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE(source_version) ON uts.web_invalidation_floors TO uts_app;
--> statement-breakpoint
GRANT SELECT ON uts.web_invalidation_floors TO uts_import;
--> statement-breakpoint
GRANT UPDATE(revoked_at) ON uts.revocations TO uts_app, uts_import;
--> statement-breakpoint
GRANT UPDATE(legacy_credential_ref) ON uts.sign_in_methods TO uts_import;

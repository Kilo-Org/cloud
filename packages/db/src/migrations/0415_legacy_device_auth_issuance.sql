CREATE TABLE "legacy_device_auth_issuance" (
	"id" integer PRIMARY KEY NOT NULL,
	"retired" boolean NOT NULL,
	CONSTRAINT "legacy_device_auth_issuance_singleton" CHECK ("legacy_device_auth_issuance"."id" = 1)
);
--> statement-breakpoint
INSERT INTO "legacy_device_auth_issuance" ("id", "retired") VALUES (1, false);

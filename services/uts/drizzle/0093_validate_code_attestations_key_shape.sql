SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."code_attestations" VALIDATE CONSTRAINT "code_attestations_key_shape";

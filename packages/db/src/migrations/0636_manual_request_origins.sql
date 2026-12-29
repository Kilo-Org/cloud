CREATE TABLE "manual_request_origins" (
	"request_claim" "bytea" PRIMARY KEY NOT NULL,
	"user_numeric_id" integer NOT NULL,
	"first_usage_id" uuid NOT NULL,
	CONSTRAINT "manual_request_origins_claim_check" CHECK (octet_length("manual_request_origins"."request_claim") = 32)
);
--> statement-breakpoint
CREATE INDEX "IDX_manual_request_origins_user_numeric_id" ON "manual_request_origins" USING btree ("user_numeric_id");
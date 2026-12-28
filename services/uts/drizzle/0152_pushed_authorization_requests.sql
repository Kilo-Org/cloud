SET LOCAL ROLE uts_owner;
--> statement-breakpoint
CREATE TABLE "uts"."pushed_authorization_requests" (
	"request_hash" "uts"."sha256" PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"params" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pushed_authorization_requests_client_id_check" CHECK (((length(client_id) >= 1) AND (length(client_id) <= 2048))),
	CONSTRAINT "pushed_authorization_requests_params_check" CHECK (((length(params) >= 1) AND (length(params) <= 3072)))
);
--> statement-breakpoint
CREATE INDEX "pushed_authorization_requests_expires_idx" ON "uts"."pushed_authorization_requests" USING btree ("expires_at");

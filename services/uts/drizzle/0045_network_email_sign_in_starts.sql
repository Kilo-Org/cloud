CREATE TABLE "uts"."network_email_sign_in_starts" (
	"client_network" "inet" PRIMARY KEY NOT NULL,
	"starts" smallint NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "network_email_sign_in_starts_client_network_check" CHECK ((client_network = (network(client_network))::inet)),
	CONSTRAINT "network_email_sign_in_starts_starts_check" CHECK (((starts >= 1) AND (starts <= 30)))
);
--> statement-breakpoint
CREATE TABLE "uts"."network_email_start_attestations" (
	"client_network" "inet" PRIMARY KEY NOT NULL,
	"attempts" smallint NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "network_email_start_attestations_client_network_check" CHECK ((client_network = (network(client_network))::inet)),
	CONSTRAINT "network_email_start_attestations_attempts_check" CHECK (((attempts >= 1) AND (attempts <= 30)))
);
--> statement-breakpoint
CREATE TABLE "uts"."email_start_play_decode_budget" (
	"budget_day" date PRIMARY KEY NOT NULL,
	"decodes" integer NOT NULL,
	CONSTRAINT "email_start_play_decode_budget_decodes_check" CHECK (((decodes >= 1) AND (decodes <= 5000)))
);
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" DROP CONSTRAINT "sign_in_flows_provider_check";--> statement-breakpoint
CREATE INDEX "network_email_sign_in_starts_window_idx" ON "uts"."network_email_sign_in_starts" USING btree ("window_started_at");--> statement-breakpoint
CREATE INDEX "network_email_start_attestations_window_idx" ON "uts"."network_email_start_attestations" USING btree ("window_started_at");--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_provider_check" CHECK (((provider <> 'email'::uts.sign_in_provider) OR (intent = 'sign_in'::uts.sign_in_intent)));
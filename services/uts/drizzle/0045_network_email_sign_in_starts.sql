CREATE TABLE "uts"."network_email_sign_in_starts" (
	"client_network" "inet" PRIMARY KEY NOT NULL,
	"starts" smallint NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "network_email_sign_in_starts_client_network_check" CHECK ((client_network = (network(client_network))::inet)),
	CONSTRAINT "network_email_sign_in_starts_starts_check" CHECK (((starts >= 1) AND (starts <= 30)))
);
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" DROP CONSTRAINT "sign_in_flows_provider_check";--> statement-breakpoint
CREATE INDEX "network_email_sign_in_starts_window_idx" ON "uts"."network_email_sign_in_starts" USING btree ("window_started_at");--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_provider_check" CHECK (((provider <> 'email'::uts.sign_in_provider) OR (intent = 'sign_in'::uts.sign_in_intent)));
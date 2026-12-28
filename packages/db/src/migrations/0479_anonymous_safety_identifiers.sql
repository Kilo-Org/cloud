CREATE TABLE "anonymous_safety_identifiers" (
	"http_ip_id" integer PRIMARY KEY NOT NULL,
	"openrouter_upstream_safety_identifier" text NOT NULL,
	"openrouter_downstream_safety_identifier" text NOT NULL,
	"vercel_downstream_safety_identifier" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "anonymous_safety_identifiers" ADD CONSTRAINT "anonymous_safety_identifiers_http_ip_id_http_ip_http_ip_id_fk" FOREIGN KEY ("http_ip_id") REFERENCES "public"."http_ip"("http_ip_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_anon_openrouter_upstream" ON "anonymous_safety_identifiers" USING btree ("openrouter_upstream_safety_identifier");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_anon_openrouter_downstream" ON "anonymous_safety_identifiers" USING btree ("openrouter_downstream_safety_identifier");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_anon_vercel_downstream" ON "anonymous_safety_identifiers" USING btree ("vercel_downstream_safety_identifier");
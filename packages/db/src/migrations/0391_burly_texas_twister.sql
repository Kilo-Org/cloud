CREATE TABLE "web_browser_authorities" (
	"binding_hash" text PRIMARY KEY NOT NULL,
	"generation" uuid NOT NULL,
	"state" text NOT NULL,
	"family" text,
	"credential_hash" text,
	"user_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"binding_expires_at" timestamp with time zone NOT NULL,
	"reservation_hash" text,
	"reservation_action" text,
	"reservation_rotated" boolean DEFAULT false NOT NULL,
	"reservation_expires_at" timestamp with time zone,
	"last_end_hash" text
);
--> statement-breakpoint
CREATE TABLE "web_browser_continuations" (
	"proof_hash" text PRIMARY KEY NOT NULL,
	"binding_hash" text NOT NULL,
	"generation" uuid NOT NULL,
	"kind" text NOT NULL,
	"user_id" text,
	"captcha_guid" uuid,
	"facts" jsonb,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "web_browser_continuations" ADD CONSTRAINT "web_browser_continuations_binding_hash_web_browser_authorities_binding_hash_fk" FOREIGN KEY ("binding_hash") REFERENCES "public"."web_browser_authorities"("binding_hash") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_web_browser_authorities_binding_expiry" ON "web_browser_authorities" USING btree ("binding_expires_at");--> statement-breakpoint
CREATE INDEX "idx_web_browser_authorities_user_id" ON "web_browser_authorities" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_web_browser_continuations_binding" ON "web_browser_continuations" USING btree ("binding_hash");--> statement-breakpoint
CREATE INDEX "idx_web_browser_continuations_expires_at" ON "web_browser_continuations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_web_browser_continuations_user_id" ON "web_browser_continuations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_web_browser_continuations_captcha_guid" ON "web_browser_continuations" USING btree ("captcha_guid");
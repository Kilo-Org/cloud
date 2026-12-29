CREATE TABLE "chaos_auth_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"kilo_user_id" text NOT NULL,
	"audience" text NOT NULL,
	"state" text NOT NULL,
	"code_challenge" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_chaos_auth_codes_expires_at_future" CHECK ("chaos_auth_codes"."expires_at" > "chaos_auth_codes"."created_at")
);
--> statement-breakpoint
ALTER TABLE "chaos_auth_codes" ADD CONSTRAINT "chaos_auth_codes_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_chaos_auth_codes_kilo_user_id" ON "chaos_auth_codes" USING btree ("kilo_user_id");--> statement-breakpoint
CREATE INDEX "idx_chaos_auth_codes_expires_at" ON "chaos_auth_codes" USING btree ("expires_at");
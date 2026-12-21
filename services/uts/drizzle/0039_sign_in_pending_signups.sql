CREATE TABLE "uts"."sign_in_pending_signups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"admission_id" uuid NOT NULL,
	"provider" "uts"."sign_in_provider" NOT NULL,
	"subject" text NOT NULL,
	"email" "uts"."email" NOT NULL,
	"email_proven" boolean NOT NULL,
	"method" "uts"."auth_method" NOT NULL,
	"turnstile_passed" boolean NOT NULL,
	"client_id" text,
	"hosted_domain" text,
	"name" text,
	"image_url" text,
	"return_to" text NOT NULL,
	"cookie_hash" "uts"."sha256" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "sign_in_pending_signups_admission_key" UNIQUE("admission_id"),
	CONSTRAINT "sign_in_pending_signups_cookie_key" UNIQUE("cookie_hash"),
	CONSTRAINT "sign_in_pending_signups_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:10:00'::interval)))),
	CONSTRAINT "sign_in_pending_signups_return_to_check" CHECK (((length(return_to) <= 4096) AND (return_to ~ '^/([^/\\]|$)'::text) AND (return_to !~ '[[:cntrl:]]'::text))),
	CONSTRAINT "sign_in_pending_signups_subject_check" CHECK (((length(subject) >= 1) AND (length(subject) <= 320))),
	CONSTRAINT "sign_in_pending_signups_method_check" CHECK ((method = ANY (ARRAY['oauth'::uts.auth_method, 'email_code'::uts.auth_method, 'email_link'::uts.auth_method]))),
	CONSTRAINT "sign_in_pending_signups_profile_check" CHECK ((((name IS NULL) OR (length(name) <= 256)) AND ((image_url IS NULL) OR (length(image_url) <= 2048)) AND ((hosted_domain IS NULL) OR (length(hosted_domain) <= 253)) AND ((client_id IS NULL) OR (length(client_id) <= 512)))),
	CONSTRAINT "sign_in_pending_signups_consumed_shape" CHECK (((consumed_at IS NULL) OR (consumed_at >= created_at)))
);
--> statement-breakpoint
CREATE INDEX "sign_in_pending_signups_expires_idx" ON "uts"."sign_in_pending_signups" USING btree ("expires_at");
CREATE TABLE "web_uts_authority"."uts_web_authority_sender_fences" (
	"renewal_id" uuid PRIMARY KEY NOT NULL,
	"held_until" timestamp with time zone NOT NULL
);

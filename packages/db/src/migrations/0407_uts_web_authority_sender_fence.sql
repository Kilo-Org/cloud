CREATE TABLE "web_uts_authority"."uts_web_authority_sender_fences" (
	"id" boolean PRIMARY KEY NOT NULL,
	"held_until" timestamp with time zone NOT NULL,
	CONSTRAINT "uts_web_authority_sender_fences_single_row" CHECK ("web_uts_authority"."uts_web_authority_sender_fences"."id")
);

CREATE TABLE "uts"."revocation_feed_meta" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"rev" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "revocation_feed_meta_singleton" CHECK ((id = 1))
);
--> statement-breakpoint
ALTER TABLE "uts"."revocations" ADD COLUMN "feed_seq" bigint;--> statement-breakpoint
CREATE INDEX "revocations_feed_seq_idx" ON "uts"."revocations" USING btree ("feed_seq");--> statement-breakpoint
INSERT INTO "uts"."revocation_feed_meta" ("id", "rev") VALUES (1, 0) ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "uts"."stamp_revocation_feed_seq"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  next_rev bigint;
BEGIN
  UPDATE "uts"."revocation_feed_meta"
    SET "rev" = "rev" + 1
    WHERE "id" = 1
    RETURNING "rev" INTO next_rev;
  IF next_rev IS NULL THEN
    RAISE EXCEPTION uts.revocation_feed_meta

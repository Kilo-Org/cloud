CREATE SEQUENCE "uts"."revocation_feed_seq" START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1;
--> statement-breakpoint
ALTER TABLE "uts"."revocations" ADD COLUMN "feed_seq" bigint;
--> statement-breakpoint
UPDATE "uts"."revocations" r SET "feed_seq" = s.rn FROM (
  SELECT "id", row_number() OVER (ORDER BY "revoked_at", "id") AS rn FROM "uts"."revocations"
) s WHERE r."id" = s."id";
--> statement-breakpoint
SELECT pg_catalog.setval('uts.revocation_feed_seq', COALESCE((SELECT max("feed_seq") FROM "uts"."revocations"), 0) + 1, false);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "uts"."stamp_revocation_feed_seq"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN NEW."feed_seq" := pg_catalog.nextval('uts.revocation_feed_seq'); RETURN NEW; END; $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "uts"."stamp_revocation_feed_seq"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "revocations_feed_seq_stamp" BEFORE INSERT OR UPDATE ON "uts"."revocations"
  FOR EACH ROW EXECUTE FUNCTION "uts"."stamp_revocation_feed_seq"();
--> statement-breakpoint
CREATE INDEX "revocations_feed_seq_idx" ON "uts"."revocations" USING btree ("feed_seq");
--> statement-breakpoint
GRANT USAGE ON SEQUENCE "uts"."revocation_feed_seq" TO "uts_app";

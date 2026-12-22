-- Add nullable RFC 8707 `resources` and RFC 9396 `authorization_details` columns to
-- `uts.device_codes` without rewriting the heap (plain `text[]` / `jsonb` + NOT VALID checks;
-- 0151 validates both checks under SHARE UPDATE EXCLUSIVE and grants INSERT to uts_app).
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.device_codes IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD COLUMN "resources" text[];--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD COLUMN "authorization_details" jsonb;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD CONSTRAINT "device_codes_resources_valid" CHECK (((resources IS NULL) OR uts.is_resource_set(resources))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD CONSTRAINT "device_codes_authorization_details_check" CHECK (((authorization_details IS NULL) OR ((jsonb_typeof(authorization_details) = 'array'::text) AND (octet_length((authorization_details)::text) <= 4096)))) NOT VALID;

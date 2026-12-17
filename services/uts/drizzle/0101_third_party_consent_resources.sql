SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- A canonical RFC 8707 resource set (CIMD section 10.12): 1 to 16 resources of 1 to 255
-- characters, strictly ascending in byte order, so equal sets have one spelling and a consent is
-- per resource set. Like `uts.is_scope_set`, the set must start at index 1: the order check reads
-- `value[position - 1]` with `position` counted from 1.
CREATE FUNCTION uts.is_resource_set(value text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
RETURN cardinality(value) BETWEEN 1 AND 16
  AND array_ndims(value) = 1
  AND array_lower(value, 1) = 1
  AND array_position(value, NULL) IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM unnest(value) WITH ORDINALITY AS resource(name, position)
    WHERE length(resource.name) NOT BETWEEN 1 AND 255
      OR (resource.position > 1 AND resource.name COLLATE "C" <= value[resource.position - 1] COLLATE "C")
  );
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.is_resource_set(text[]) FROM PUBLIC;
--> statement-breakpoint
-- CHECK constraints call it as the writing role: the app inserts and withdraws consents, and the
-- import role revokes them (0033), so both need it before the constraint below exists.
GRANT EXECUTE ON FUNCTION uts.is_resource_set(text[]) TO uts_app, uts_import;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on third_party_consents with bounded NOWAIT retries so live consent
-- reads and writes never queue behind DDL. Plain `text[]` with a NOT VALID check is metadata-only;
-- 0104 validates the check under SHARE UPDATE EXCLUSIVE and grants INSERT on the column.

DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.third_party_consents IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER TABLE "uts"."third_party_consents" ADD COLUMN "resources" text[];--> statement-breakpoint
ALTER TABLE "uts"."third_party_consents" ADD CONSTRAINT "third_party_consents_resources_valid" CHECK (((resources IS NULL) OR uts.is_resource_set(resources))) NOT VALID;

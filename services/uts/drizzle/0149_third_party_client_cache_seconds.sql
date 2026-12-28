SET LOCAL ROLE uts_owner;
--> statement-breakpoint

ALTER TABLE "uts"."third_party_clients"
  ADD COLUMN "cache_seconds" integer NOT NULL DEFAULT 3600;
--> statement-breakpoint

UPDATE uts.third_party_clients
SET cache_seconds = CASE
  WHEN cache_expires_at = 'infinity'::timestamptz THEN 3600
  ELSE LEAST(
    86400,
    GREATEST(300, FLOOR(EXTRACT(EPOCH FROM (cache_expires_at - fetched_at))))
  )::integer
END;
--> statement-breakpoint

ALTER TABLE "uts"."third_party_clients"
  ADD CONSTRAINT "third_party_clients_cache_seconds_check"
  CHECK (cache_seconds >= 300 AND cache_seconds <= 86400);
--> statement-breakpoint

GRANT INSERT (cache_seconds), UPDATE (cache_seconds)
ON uts.third_party_clients TO uts_app;
--> statement-breakpoint

DROP TRIGGER third_party_clients_protect_blocked_metadata ON uts.third_party_clients;
--> statement-breakpoint

CREATE TRIGGER third_party_clients_protect_blocked_metadata
BEFORE UPDATE OF client_name, redirect_uris, document, etag, fetched_at, cache_expires_at,
  cache_seconds
ON uts.third_party_clients
FOR EACH ROW EXECUTE FUNCTION uts.protect_blocked_client_metadata();

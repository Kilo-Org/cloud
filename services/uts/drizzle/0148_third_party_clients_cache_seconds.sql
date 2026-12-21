SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Persist the bounded effective cache lifetime so a CIMD `304` that omits `Cache-Control` keeps
-- the cached document's freshness instead of reverting to the default hour (RFC 9111 3.2/4.3.4).
ALTER TABLE uts.third_party_clients
  ADD COLUMN IF NOT EXISTS cache_seconds integer;
--> statement-breakpoint
UPDATE uts.third_party_clients
SET cache_seconds = CASE
  WHEN cache_expires_at = 'infinity'::timestamptz THEN 86400
  ELSE LEAST(
    86400,
    GREATEST(
      300,
      FLOOR(EXTRACT(EPOCH FROM (cache_expires_at - fetched_at)))::integer
    )
  )
END
WHERE cache_seconds IS NULL;
--> statement-breakpoint
ALTER TABLE uts.third_party_clients
  ALTER COLUMN cache_seconds SET DEFAULT 3600;
--> statement-breakpoint
ALTER TABLE uts.third_party_clients
  ALTER COLUMN cache_seconds SET NOT NULL;
--> statement-breakpoint
ALTER TABLE uts.third_party_clients
  ADD CONSTRAINT third_party_clients_cache_seconds_check
  CHECK (cache_seconds >= 300 AND cache_seconds <= 86400);
--> statement-breakpoint
GRANT INSERT (cache_seconds), UPDATE (cache_seconds)
ON uts.third_party_clients TO uts_app;
--> statement-breakpoint
DROP TRIGGER IF EXISTS third_party_clients_protect_blocked_metadata ON uts.third_party_clients;
--> statement-breakpoint
CREATE TRIGGER third_party_clients_protect_blocked_metadata
BEFORE UPDATE OF client_name, redirect_uris, document, etag, fetched_at, cache_expires_at, cache_seconds
ON uts.third_party_clients
FOR EACH ROW EXECUTE FUNCTION uts.protect_blocked_client_metadata();
--> statement-breakpoint
RESET ROLE;

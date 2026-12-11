SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (client_id, client_name, redirect_uris, document, etag, fetched_at, cache_expires_at),
      UPDATE (client_name, redirect_uris, document, etag, fetched_at, cache_expires_at)
ON uts.third_party_clients TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.protect_blocked_client_metadata() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status = 'blocked' THEN
    RAISE EXCEPTION 'blocked client metadata is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER third_party_clients_protect_blocked_metadata
BEFORE UPDATE OF client_name, redirect_uris, document, etag, fetched_at, cache_expires_at
ON uts.third_party_clients
FOR EACH ROW EXECUTE FUNCTION uts.protect_blocked_client_metadata();

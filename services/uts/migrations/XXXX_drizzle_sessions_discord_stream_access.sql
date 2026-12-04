SET LOCAL ROLE uts_owner;

GRANT SELECT, INSERT ON uts.discord_run_streams TO uts_app;
GRANT SELECT, INSERT, DELETE ON uts.discord_run_stream_tickets TO uts_app;

-- Until the parent runtime is converted, retain its share-lock boundary without granting
-- application updates on the pepper generation or direct access to its verifier columns.
ALTER FUNCTION uts.live_discord_stream_run(text, uuid) SECURITY DEFINER;
GRANT EXECUTE ON FUNCTION uts.live_discord_stream_run(text, uuid) TO uts_app;

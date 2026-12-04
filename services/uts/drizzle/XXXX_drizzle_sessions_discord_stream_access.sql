SET LOCAL ROLE uts_owner;

GRANT SELECT, INSERT ON uts.discord_run_streams TO uts_app;
GRANT SELECT, INSERT, DELETE ON uts.discord_run_stream_tickets TO uts_app;

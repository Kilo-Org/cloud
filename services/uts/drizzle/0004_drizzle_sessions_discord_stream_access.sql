SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT SELECT, INSERT ON uts.discord_run_streams TO uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON uts.discord_run_stream_tickets TO uts_app;

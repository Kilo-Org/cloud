DO $$
DECLARE
	restricted_role text;
BEGIN
	REVOKE ALL ON TABLE public.microdollar_usage_view, public.play_integrity_decode_budget, public.web_session_revoked_sessions, public.web_session_signout_attempts FROM PUBLIC RESTRICT;

	FOREACH restricted_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'kilo_lease_replica_read', 'uts_reader'] LOOP
		IF pg_catalog.to_regrole(restricted_role) IS NOT NULL THEN
			EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.microdollar_usage_view, public.play_integrity_decode_budget, public.web_session_revoked_sessions, public.web_session_signout_attempts FROM %I RESTRICT', restricted_role);
		END IF;
	END LOOP;
END $$;

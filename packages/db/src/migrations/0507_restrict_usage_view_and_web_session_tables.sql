ALTER TABLE "play_integrity_decode_budget" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "web_session_revoked_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "web_session_signout_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER VIEW "public"."microdollar_usage_view" SET (security_invoker = true);--> statement-breakpoint
DO $$
DECLARE
	protected_role text;
	runtime_role text;
	policy_table text;
BEGIN
	REVOKE ALL ON TABLE
		public.microdollar_usage_view,
		public.web_session_signout_attempts,
		public.web_session_revoked_sessions,
		public.play_integrity_decode_budget
	FROM PUBLIC RESTRICT;

	FOREACH protected_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'kilo_lease_replica_read', 'uts_reader'] LOOP
		IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = protected_role) THEN
			EXECUTE pg_catalog.format(
				'REVOKE ALL ON TABLE public.microdollar_usage_view, public.web_session_signout_attempts, public.web_session_revoked_sessions, public.play_integrity_decode_budget FROM %I RESTRICT',
				protected_role
			);
		END IF;
	END LOOP;

	FOREACH runtime_role IN ARRAY ARRAY['kilocode_web', 'kilocode_worker'] LOOP
		IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = runtime_role) THEN
			EXECUTE pg_catalog.format(
				'GRANT SELECT ON TABLE public.microdollar_usage_view TO %I',
				runtime_role
			);
			EXECUTE pg_catalog.format(
				'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.web_session_signout_attempts, public.web_session_revoked_sessions, public.play_integrity_decode_budget TO %I',
				runtime_role
			);
			FOREACH policy_table IN ARRAY ARRAY['web_session_signout_attempts', 'web_session_revoked_sessions', 'play_integrity_decode_budget'] LOOP
				EXECUTE pg_catalog.format(
					'DROP POLICY IF EXISTS %I ON public.%I',
					runtime_role || '_runtime_access',
					policy_table
				);
				EXECUTE pg_catalog.format(
					'CREATE POLICY %I ON public.%I FOR ALL TO %I USING (true) WITH CHECK (true)',
					runtime_role || '_runtime_access',
					policy_table,
					runtime_role
				);
			END LOOP;
		END IF;
	END LOOP;
END $$;

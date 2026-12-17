ALTER VIEW "public"."microdollar_usage_view" SET (security_invoker = true);--> statement-breakpoint
ALTER TABLE "play_integrity_decode_budget" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "web_session_revoked_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "web_session_signout_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
DECLARE
	protected_relation text;
	protected_role text;
BEGIN
	FOREACH protected_relation IN ARRAY ARRAY[
		'public.microdollar_usage_view',
		'public.play_integrity_decode_budget',
		'public.web_session_revoked_sessions',
		'public.web_session_signout_attempts'
	] LOOP
		EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %s FROM PUBLIC RESTRICT', protected_relation);
		FOREACH protected_role IN ARRAY ARRAY[
			'anon',
			'authenticated',
			'service_role',
			'kilo_lease_replica_read',
			'uts_reader'
		] LOOP
			IF pg_catalog.to_regrole(protected_role) IS NOT NULL THEN
				EXECUTE pg_catalog.format(
					'REVOKE ALL ON TABLE %s FROM %I RESTRICT',
					protected_relation,
					protected_role
				);
			END IF;
		END LOOP;
	END LOOP;
END $$;

-- Run as the owner of public.microdollar_usage_with_metadata (postgres in
-- production) before applying 0654_harden_public_schema_default_and_post_0549_privileges.
-- Drizzle migrations run as kilocode_app, which cannot alter a postgres-owned view
-- or revoke its grants.
DO $$
DECLARE
	api_roles constant text[] := ARRAY['anon', 'authenticated', 'service_role'];
	api_role text;
	view_oid oid;
	column_relation record;
	prev_lock_timeout text;
	prev_search_path text;
	attempt integer;
BEGIN
	SELECT pg_catalog.current_setting('lock_timeout') INTO prev_lock_timeout;
	SELECT pg_catalog.current_setting('search_path') INTO prev_search_path;
	PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
	PERFORM pg_catalog.set_config('lock_timeout', '500ms', true);

	SELECT c.oid
	INTO view_oid
	FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = 'public'
		AND c.relname = 'microdollar_usage_with_metadata'
		AND c.relkind = 'v';

	IF view_oid IS NULL THEN
		PERFORM pg_catalog.set_config('lock_timeout', prev_lock_timeout, true);
		PERFORM pg_catalog.set_config('search_path', prev_search_path, true);
		RETURN;
	END IF;

	IF NOT EXISTS (
		SELECT 1
		FROM pg_catalog.pg_class c
		WHERE c.oid = view_oid
			AND c.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
	) THEN
		RAISE EXCEPTION 'public.microdollar_usage_with_metadata must be altered by its owner, not %', current_user;
	END IF;

	FOR attempt IN 1..3 LOOP
		BEGIN
			EXECUTE 'ALTER VIEW "public"."microdollar_usage_with_metadata" SET (security_invoker = true)';
			EXIT;
		EXCEPTION WHEN lock_not_available THEN
			IF attempt = 3 THEN RAISE; END IF;
			PERFORM pg_catalog.pg_sleep(0.5);
		END;
	END LOOP;
	PERFORM pg_catalog.set_config('lock_timeout', prev_lock_timeout, true);

	EXECUTE 'REVOKE ALL ON TABLE "public"."microdollar_usage_with_metadata" FROM PUBLIC RESTRICT';

	FOREACH api_role IN ARRAY api_roles LOOP
		IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
			EXECUTE pg_catalog.format(
				'REVOKE ALL ON TABLE %I.%I FROM %I RESTRICT',
				'public', 'microdollar_usage_with_metadata', api_role
			);
		END IF;
	END LOOP;

	FOR column_relation IN
		SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname), ', ' ORDER BY a.attnum) AS column_list
		FROM pg_catalog.pg_attribute a
		WHERE a.attrelid = view_oid
			AND a.attnum > 0
			AND NOT a.attisdropped
			AND a.attacl IS NOT NULL
			AND EXISTS (
				SELECT 1
				FROM pg_catalog.aclexplode(a.attacl) AS acl
				WHERE acl.grantee = 0
					OR EXISTS (
						SELECT 1
						FROM pg_catalog.pg_roles api_role_row
						WHERE api_role_row.oid = acl.grantee
							AND api_role_row.rolname = ANY (api_roles)
					)
			)
	LOOP
		IF column_relation.column_list IS NOT NULL THEN
			EXECUTE pg_catalog.format(
				'REVOKE ALL (%s) ON TABLE %I.%I FROM PUBLIC RESTRICT',
				column_relation.column_list, 'public', 'microdollar_usage_with_metadata'
			);
			FOREACH api_role IN ARRAY api_roles LOOP
				IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
					EXECUTE pg_catalog.format(
						'REVOKE ALL (%s) ON TABLE %I.%I FROM %I RESTRICT',
						column_relation.column_list, 'public', 'microdollar_usage_with_metadata', api_role
					);
				END IF;
			END LOOP;
		END IF;
	END LOOP;
	PERFORM pg_catalog.set_config('search_path', prev_search_path, true);
END $$;

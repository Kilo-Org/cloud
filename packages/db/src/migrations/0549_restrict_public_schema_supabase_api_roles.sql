DO $$
DECLARE
	api_roles constant text[] := ARRAY['anon', 'authenticated', 'service_role'];
	api_role text;
	relation record;
	routine record;
BEGIN
	FOREACH api_role IN ARRAY api_roles LOOP
		IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I RESTRICT', api_role);
		END IF;
	END LOOP;

	FOR relation IN
		SELECT
			c.relkind,
			pg_catalog.format('%I.%I', n.nspname, c.relname) AS qualified_name
		FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public'
			AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
			AND c.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
		ORDER BY c.relkind, c.relname
	LOOP
		IF relation.relkind = 'S' THEN
			EXECUTE pg_catalog.format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC RESTRICT', relation.qualified_name);
		ELSE
			EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %s FROM PUBLIC RESTRICT', relation.qualified_name);
		END IF;

		FOREACH api_role IN ARRAY api_roles LOOP
			IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
				IF relation.relkind = 'S' THEN
					EXECUTE pg_catalog.format('REVOKE ALL ON SEQUENCE %s FROM %I RESTRICT', relation.qualified_name, api_role);
				ELSE
					EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %s FROM %I RESTRICT', relation.qualified_name, api_role);
				END IF;
			END IF;
		END LOOP;
	END LOOP;

	FOR routine IN
		SELECT
			p.prosecdef,
			pg_catalog.format(
				'%I.%I(%s)',
				n.nspname,
				p.proname,
				pg_catalog.pg_get_function_identity_arguments(p.oid)
			) AS qualified_name
		FROM pg_catalog.pg_proc p
		JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public'
			AND p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
		ORDER BY p.proname, p.oid
	LOOP
		IF routine.prosecdef THEN
			EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC RESTRICT', routine.qualified_name);
		END IF;

		FOREACH api_role IN ARRAY api_roles LOOP
			IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
				EXECUTE pg_catalog.format('REVOKE ALL ON ROUTINE %s FROM %I RESTRICT', routine.qualified_name, api_role);
			END IF;
		END LOOP;
	END LOOP;
END $$;

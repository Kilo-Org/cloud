DO $$
DECLARE
	api_roles constant text[] := ARRAY['anon', 'authenticated', 'service_role'];
	runtime_roles constant text[] := ARRAY['kilocode_web', 'kilocode_worker'];
	api_role text;
	runtime_role text;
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

	EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC RESTRICT';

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
		EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC RESTRICT', routine.qualified_name);

		IF NOT routine.prosecdef THEN
			FOREACH runtime_role IN ARRAY runtime_roles LOOP
				IF pg_catalog.to_regrole(runtime_role) IS NOT NULL THEN
					EXECUTE pg_catalog.format('GRANT EXECUTE ON ROUTINE %s TO %I', routine.qualified_name, runtime_role);
				END IF;
			END LOOP;
		END IF;

		FOREACH api_role IN ARRAY api_roles LOOP
			IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
				EXECUTE pg_catalog.format('REVOKE ALL ON ROUTINE %s FROM %I RESTRICT', routine.qualified_name, api_role);
			END IF;
		END LOOP;
	END LOOP;

	FOR relation IN
		SELECT
			c.relowner::regrole::text AS owner_name,
			pg_catalog.format('%I.%I', n.nspname, c.relname) AS qualified_name
		FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public'
			AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
			AND c.relowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
			AND (
				EXISTS (
					SELECT 1
					FROM pg_catalog.aclexplode(
						COALESCE(
							c.relacl,
							pg_catalog.acldefault(
								CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END,
								c.relowner
							)
						)
					) AS acl
					WHERE acl.grantee = 0
				)
				OR EXISTS (
					SELECT 1
					FROM pg_catalog.pg_attribute a
					WHERE a.attrelid = c.oid
						AND a.attnum > 0
						AND NOT a.attisdropped
						AND a.attacl IS NOT NULL
						AND EXISTS (
							SELECT 1
							FROM pg_catalog.aclexplode(a.attacl) AS acl
							WHERE acl.grantee = 0
						)
				)
				OR EXISTS (
					SELECT 1
					FROM pg_catalog.pg_roles api_role_row
					WHERE api_role_row.rolname = ANY (api_roles)
						AND (
							CASE
								WHEN c.relkind = 'S' THEN
									pg_catalog.has_sequence_privilege(api_role_row.oid, c.oid, 'USAGE')
									OR pg_catalog.has_sequence_privilege(api_role_row.oid, c.oid, 'SELECT')
									OR pg_catalog.has_sequence_privilege(api_role_row.oid, c.oid, 'UPDATE')
								ELSE
									pg_catalog.has_table_privilege(api_role_row.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
									OR pg_catalog.has_any_column_privilege(api_role_row.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
							END
						)
				)
			)
		ORDER BY n.nspname, c.relname
	LOOP
		RAISE WARNING 'public relation % is owned by % and still grants PUBLIC or an API role; revoke it as % or the object owner',
			relation.qualified_name, relation.owner_name, relation.owner_name;
	END LOOP;

	FOR routine IN
		SELECT
			p.proowner::regrole::text AS owner_name,
			pg_catalog.format(
				'%I.%I(%s)',
				n.nspname,
				p.proname,
				pg_catalog.pg_get_function_identity_arguments(p.oid)
			) AS qualified_name
		FROM pg_catalog.pg_proc p
		JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public'
			AND p.proowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
			AND (
				EXISTS (
					SELECT 1
					FROM pg_catalog.aclexplode(
						COALESCE(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
					) AS acl
					WHERE acl.grantee = 0
				)
				OR EXISTS (
					SELECT 1
					FROM pg_catalog.pg_roles api_role_row
					WHERE api_role_row.rolname = ANY (api_roles)
						AND pg_catalog.has_function_privilege(api_role_row.oid, p.oid, 'EXECUTE')
				)
			)
		ORDER BY p.proname, p.oid
	LOOP
		RAISE WARNING 'public routine % is owned by % and still grants PUBLIC or an API role; revoke it as % or the object owner',
			routine.qualified_name, routine.owner_name, routine.owner_name;
	END LOOP;
END $$;

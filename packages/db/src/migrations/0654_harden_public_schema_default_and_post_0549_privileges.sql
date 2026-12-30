-- Global (non-schema-qualified) default privileges and the built-in PUBLIC EXECUTE
-- default on functions are not removed by 0549's schema-scoped ALTER DEFAULT
-- PRIVILEGES. Re-sweep public objects created after 0549 and harden the reporting
-- view that was created without security_invoker.
DO $$
DECLARE
	api_roles constant text[] := ARRAY['anon', 'authenticated', 'service_role'];
	runtime_roles constant text[] := ARRAY['kilocode_web', 'kilocode_worker'];
	api_role text;
	runtime_role text;
	relation record;
	routine record;
	default_acl record;
	view_oid oid;
	view_owner oid;
	view_reloptions text[];
	view_hardened boolean;
	view_exposed boolean;
	column_relation record;
	prev_lock_timeout text;
	attempt integer;
BEGIN
	EXECUTE 'ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM PUBLIC RESTRICT';
	EXECUTE 'ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC RESTRICT';
	EXECUTE 'ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC RESTRICT';
	EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC RESTRICT';
	EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC RESTRICT';
	EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC RESTRICT';

	FOREACH api_role IN ARRAY api_roles LOOP
		IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I RESTRICT', api_role);
			EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I RESTRICT', api_role);
		END IF;
	END LOOP;

	SELECT c.oid, c.relowner, c.reloptions
	INTO view_oid, view_owner, view_reloptions
	FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = 'public'
		AND c.relname = 'microdollar_usage_with_metadata'
		AND c.relkind = 'v';

	IF view_oid IS NOT NULL THEN
		SELECT COALESCE(bool_or(lower(value) IN ('security_invoker=true', 'security_invoker=on', 'security_invoker=1')), false)
		INTO view_hardened
		FROM pg_catalog.unnest(COALESCE(view_reloptions, ARRAY[]::text[])) AS opt(value);

		SELECT
			EXISTS (
				SELECT 1
				FROM pg_catalog.aclexplode(
					COALESCE(c.relacl, pg_catalog.acldefault('r'::"char", c.relowner))
				) AS acl
				WHERE acl.grantee = 0
					OR EXISTS (
						SELECT 1
						FROM pg_catalog.pg_roles api_role_row
						WHERE api_role_row.oid = acl.grantee
							AND api_role_row.rolname = ANY (api_roles)
					)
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
							OR EXISTS (
								SELECT 1
								FROM pg_catalog.pg_roles api_role_row
								WHERE api_role_row.oid = acl.grantee
									AND api_role_row.rolname = ANY (api_roles)
							)
					)
			)
		INTO view_exposed
		FROM pg_catalog.pg_class c
		WHERE c.oid = view_oid;

		IF view_owner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
			IF NOT view_hardened THEN
				SELECT pg_catalog.current_setting('lock_timeout') INTO prev_lock_timeout;
				SET LOCAL lock_timeout = '500ms';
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
			END IF;

			EXECUTE 'REVOKE ALL ON TABLE "public"."microdollar_usage_with_metadata" FROM PUBLIC RESTRICT';
			FOREACH api_role IN ARRAY api_roles LOOP
				IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
					EXECUTE pg_catalog.format('REVOKE ALL ON TABLE %I.%I FROM %I RESTRICT', 'public', 'microdollar_usage_with_metadata', api_role);
				END IF;
			END LOOP;
		ELSIF NOT view_hardened OR view_exposed THEN
			RAISE EXCEPTION 'public view microdollar_usage_with_metadata is owned by %; have the owner run services/sts/sql/restrict-usage-view.sql as % before applying this migration',
				pg_catalog.pg_get_userbyid(view_owner), pg_catalog.pg_get_userbyid(view_owner);
		END IF;
	END IF;

	FOR relation IN
		SELECT
			c.oid AS rel_oid,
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

		IF relation.relkind <> 'S' THEN
			FOR column_relation IN
				SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname), ', ' ORDER BY a.attnum) AS column_list
				FROM pg_catalog.pg_attribute a
				WHERE a.attrelid = relation.rel_oid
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
					EXECUTE pg_catalog.format('REVOKE ALL (%s) ON TABLE %s FROM PUBLIC RESTRICT', column_relation.column_list, relation.qualified_name);
					FOREACH api_role IN ARRAY api_roles LOOP
						IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
							EXECUTE pg_catalog.format('REVOKE ALL (%s) ON TABLE %s FROM %I RESTRICT', column_relation.column_list, relation.qualified_name, api_role);
						END IF;
					END LOOP;
				END IF;
			END LOOP;
		END IF;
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

	FOR default_acl IN
		SELECT
			r.rolname AS owner_name,
			CASE
				WHEN d.defaclnamespace = 0 THEN 'global'
				ELSE pg_catalog.format('%I', n.nspname)
			END AS scope_name,
			d.defaclobjtype
		FROM pg_catalog.pg_default_acl d
		JOIN pg_catalog.pg_roles r ON r.oid = d.defaclrole
		LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
		WHERE d.defaclrole <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
			AND (
				d.defaclnamespace = 0
				OR n.nspname = 'public'
			)
			AND (
				EXISTS (
					SELECT 1
					FROM pg_catalog.aclexplode(d.defaclacl) AS acl
					WHERE acl.grantee = 0
				)
				OR EXISTS (
					SELECT 1
					FROM pg_catalog.aclexplode(d.defaclacl) AS acl
					JOIN pg_catalog.pg_roles api_role_row ON api_role_row.oid = acl.grantee
					WHERE api_role_row.rolname = ANY (api_roles)
				)
			)
		ORDER BY r.rolname, d.defaclnamespace, d.defaclobjtype
	LOOP
		RAISE WARNING 'default privileges for role % in scope % (object type %) still grant PUBLIC or an API role; revoke them as % or the role owner',
			default_acl.owner_name, default_acl.scope_name, default_acl.defaclobjtype, default_acl.owner_name;
	END LOOP;
END $$;

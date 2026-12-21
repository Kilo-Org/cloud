-- Operator provisioning for the emergency signing-key removal (design 5.7): the `uts_kid_revoker`
-- capability role and its two logins. This is NOT a migration: cluster roles are provisioned by
-- an operator (an admin login holding CREATEROLE), never by the shipped migration workflow,
-- whose STS lease is deliberately NOCREATEROLE. Run it once per cluster — before or after
-- drizzle migration 0048 lands; both this script and 0048 grant USAGE/EXECUTE only when the
-- schema/routine already exist, so either order converges, and re-running changes nothing.
--
-- The logins get no password here: provisioning sets the first one and the rotation job sets
-- the rest, exactly as for the 0000 logins. `uts_owner` stays NOLOGIN; nobody logs in as it.
--
-- An existing role is reused only when it is exactly what this script creates: the script fails
-- before granting anything when a reserved role carries a privileged attribute (or the capability
-- role can log in), or when any membership touches one beyond the expected ones (the capability
-- role granted to its two logins, each login granted to `uts_owner`, and the admin-only grant
-- PostgreSQL gives the operator that created a role). On first activation (the capability role
-- does not yet exist, so this script has never run) any pre-existing login is refused as
-- unknown-provenance: adopting one could adopt a password and memberships its creator chose.
-- Each block runs with the catalog alone on its search path, so no routine in a writable schema
-- can stand in for a built-in.
DO $kid_revoker_role$
DECLARE
  login_suffix text;
  login_role text;
  offending text;
BEGIN
  SET LOCAL search_path = pg_catalog, pg_temp;
  SELECT pg_catalog.string_agg(r.rolname::text, ', ' ORDER BY r.rolname) INTO offending
  FROM pg_catalog.pg_roles AS r
  WHERE r.rolname IN ('uts_kid_revoker', 'uts_kid_revoker_a', 'uts_kid_revoker_b')
    AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
      OR (r.rolname = 'uts_kid_revoker' AND r.rolcanlogin));
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'reserved role(s) % already exist with a privileged attribute', offending
      USING ERRCODE = '42501';
  END IF;
  SELECT pg_catalog.string_agg(
      pg_catalog.format('%s in %s', member.rolname, granted.rolname), ', '
      ORDER BY member.rolname, granted.rolname
    ) INTO offending
  FROM pg_catalog.pg_auth_members AS membership
  JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
  JOIN pg_catalog.pg_roles AS member ON member.oid = membership.member
  WHERE (granted.rolname IN ('uts_kid_revoker', 'uts_kid_revoker_a', 'uts_kid_revoker_b')
      OR member.rolname IN ('uts_kid_revoker', 'uts_kid_revoker_a', 'uts_kid_revoker_b'))
    AND NOT (
      (granted.rolname = 'uts_kid_revoker'
        AND member.rolname IN ('uts_kid_revoker_a', 'uts_kid_revoker_b')
        AND NOT membership.admin_option)
      OR (granted.rolname IN ('uts_kid_revoker_a', 'uts_kid_revoker_b')
        AND member.rolname = 'uts_owner'
        AND NOT membership.admin_option AND NOT membership.set_option)
      OR (granted.rolname IN ('uts_kid_revoker', 'uts_kid_revoker_a', 'uts_kid_revoker_b')
        AND membership.admin_option AND NOT membership.inherit_option
        AND NOT membership.set_option
        AND member.rolname = current_user)
    );
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'reserved role memberships outside the expected set: %', offending
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_kid_revoker') THEN
    SELECT pg_catalog.string_agg(r.rolname::text, ', ' ORDER BY r.rolname) INTO offending
    FROM pg_catalog.pg_roles AS r
    WHERE r.rolname IN ('uts_kid_revoker_a', 'uts_kid_revoker_b');
    IF offending IS NOT NULL THEN
      RAISE EXCEPTION
        'pre-existing kid revoker login(s) % have unknown provenance; refusing first activation',
        offending USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_kid_revoker') THEN
    CREATE ROLE uts_kid_revoker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  FOREACH login_suffix IN ARRAY ARRAY['a', 'b'] LOOP
    login_role := 'uts_kid_revoker_' || login_suffix;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = login_role) THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        login_role
      );
    END IF;
    EXECUTE pg_catalog.format('GRANT uts_kid_revoker TO %I WITH INHERIT TRUE, SET FALSE', login_role);
    EXECUTE pg_catalog.format(
      'ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', login_role, '10s'
    );
    EXECUTE pg_catalog.format('ALTER ROLE %I SET statement_timeout = %L', login_role, '5s');
    EXECUTE pg_catalog.format('ALTER ROLE %I SET transaction_timeout = %L', login_role, '10s');
    -- `uts.end_long_transactions()` runs as the owner and ends a login's session; PostgreSQL
    -- lets a role signal only the sessions of roles whose privileges it has. Guarded: on a
    -- cluster where 0000 has not run yet there is no `uts_owner` to grant to, and a re-run
    -- after 0000 applies it.
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_owner') THEN
      EXECUTE pg_catalog.format('GRANT %I TO uts_owner WITH INHERIT TRUE, SET FALSE', login_role);
    END IF;
  END LOOP;
END
$kid_revoker_role$;
--> statement-breakpoint
BEGIN;
DO $kid_revoker_grants$
BEGIN
  SET LOCAL search_path = pg_catalog, pg_temp;
  -- Only where the owner, schema and routine already exist (a re-run after 0000/0048); before
  -- them the migration's own conditional grant applies USAGE/EXECUTE instead. The provisioning
  -- login is a non-superuser admin holding `uts_owner` with INHERIT FALSE, SET TRUE (0000), so
  -- it must act as `uts_owner` for this transaction to grant privileges on owner-owned objects.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_owner')
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'uts') THEN
    EXECUTE 'SET LOCAL ROLE uts_owner';
    EXECUTE 'GRANT USAGE ON SCHEMA uts TO uts_kid_revoker';
    IF pg_catalog.to_regprocedure(
      'uts.revoke_signing_key(text, text, timestamp with time zone, text, integer, double precision, text)'
    ) IS NOT NULL THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION uts.revoke_signing_key(text, text, timestamp with time zone, text, integer, double precision, text) TO uts_kid_revoker';
    END IF;
    -- The credential-recovery clear (0051) rides the same capability role, so one Hyperdrive
    -- config and one login pair serve both staff emergency writes and no rotation is needed.
    IF pg_catalog.to_regprocedure(
      'uts.clear_credential_recovery(text, text, uuid, bigint, text, text)'
    ) IS NOT NULL THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION uts.clear_credential_recovery(text, text, uuid, bigint, text, text) TO uts_kid_revoker';
    END IF;
  END IF;
END
$kid_revoker_grants$;
COMMIT;

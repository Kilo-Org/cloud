-- Included immediately before migration 0392, in the migration session.
CREATE TABLE public.browser_acl_upgrade_control (marker int);
GRANT SELECT (marker) ON TABLE public.browser_acl_upgrade_control TO PUBLIC;
GRANT SELECT (binding_hash) ON TABLE public.web_browser_authorities, public.web_browser_continuations TO PUBLIC;

SELECT to_regrole('kilo_lease_replica_read') IS NOT NULL AS lease_exists,
       to_regrole('uts_reader') IS NOT NULL AS uts_exists \gset
\if :lease_exists
GRANT SELECT ON TABLE public.browser_acl_upgrade_control TO kilo_lease_replica_read;
GRANT SELECT ON TABLE public.web_browser_authorities, public.web_browser_continuations TO kilo_lease_replica_read;
\endif
\if :uts_exists
GRANT UPDATE (marker) ON TABLE public.browser_acl_upgrade_control TO uts_reader;
GRANT UPDATE (binding_hash) ON TABLE public.web_browser_authorities, public.web_browser_continuations TO uts_reader;
\endif

CREATE FUNCTION pg_temp.assert_browser_acl_upgrade(expected boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  probe record;
  relation regclass;
BEGIN
  FOR probe IN
    SELECT r.oid, r.rolname, v.privilege, v.table_grant
    FROM (VALUES ('browser_acl_public_probe', 'SELECT', false),
                 ('kilo_lease_replica_read', 'SELECT', true),
                 ('uts_reader', 'UPDATE', false)) AS v(role_name, privilege, table_grant)
    JOIN pg_roles r ON r.rolname = v.role_name
  LOOP
    FOREACH relation IN ARRAY ARRAY['public.web_browser_authorities'::regclass, 'public.web_browser_continuations'::regclass]
    LOOP
      IF (CASE WHEN expected AND probe.table_grant
            THEN has_table_privilege(probe.oid, relation, probe.privilege)
            ELSE has_any_column_privilege(probe.oid, relation, probe.privilege)
          END) <> expected THEN
        RAISE EXCEPTION '0392 upgrade: expected % % on % to be %', probe.rolname, probe.privilege, relation, expected;
      END IF;
    END LOOP;
    IF NOT (CASE WHEN probe.table_grant
               THEN has_table_privilege(probe.oid, 'public.browser_acl_upgrade_control', probe.privilege)
               ELSE has_any_column_privilege(probe.oid, 'public.browser_acl_upgrade_control', probe.privilege)
             END) THEN
      RAISE EXCEPTION '0392 upgrade: % lost unrelated %', probe.rolname, probe.privilege;
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN PERFORM pg_temp.assert_browser_acl_upgrade(true); END $$;

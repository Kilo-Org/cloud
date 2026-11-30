BEGIN;
SET LOCAL statement_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname IN ('kilo_lease_replica_read', 'uts_reader')) THEN
    RAISE EXCEPTION 'optional roles must be absent before fixture creation';
  END IF;
END
$$;

CREATE ROLE browser_acl_matrix_public NOLOGIN;
CREATE ROLE browser_acl_matrix_web NOLOGIN;
GRANT USAGE ON SCHEMA public TO browser_acl_matrix_public, browser_acl_matrix_web;
CREATE TABLE public.browser_acl_matrix_control (public_marker int, lease_marker int, uts_marker int);
INSERT INTO public.browser_acl_matrix_control VALUES (1, 2, 3);
GRANT SELECT (public_marker) ON TABLE public.browser_acl_matrix_control TO PUBLIC;
GRANT SELECT (binding_hash) ON TABLE public.web_browser_authorities, public.web_browser_continuations TO PUBLIC;
GRANT SELECT, UPDATE ON TABLE public.web_browser_authorities, public.web_browser_continuations TO browser_acl_matrix_web;

\if :has_lease
CREATE ROLE kilo_lease_replica_read NOLOGIN;
CREATE ROLE browser_acl_matrix_lease NOLOGIN INHERIT;
GRANT kilo_lease_replica_read TO browser_acl_matrix_lease;
GRANT USAGE ON SCHEMA public TO kilo_lease_replica_read;
GRANT SELECT ON TABLE public.web_browser_authorities, public.web_browser_continuations TO kilo_lease_replica_read;
GRANT SELECT (lease_marker) ON TABLE public.browser_acl_matrix_control TO kilo_lease_replica_read;
\endif
\if :has_uts
CREATE ROLE uts_reader NOLOGIN;
GRANT USAGE ON SCHEMA public TO uts_reader;
GRANT SELECT (generation) ON TABLE public.web_browser_authorities, public.web_browser_continuations TO uts_reader;
GRANT SELECT (uts_marker) ON TABLE public.browser_acl_matrix_control TO uts_reader;
\endif

CREATE FUNCTION pg_temp.check_browser_acl(revoked boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  probe record;
  relation_name text;
  marker int;
BEGIN
  FOR probe IN
    SELECT tests.*
    FROM (VALUES
      ('browser_acl_matrix_public', 'binding_hash', 'public_marker', 1, false),
      ('kilo_lease_replica_read', '*', 'lease_marker', 2, false),
      ('browser_acl_matrix_lease', '*', 'lease_marker', 2, false),
      ('uts_reader', 'generation', 'uts_marker', 3, false),
      ('browser_acl_matrix_web', '*', NULL, NULL, true)
    ) AS tests(role_name, browser_columns, control_column, control_value, is_web)
    JOIN pg_catalog.pg_roles r ON r.rolname = tests.role_name
  LOOP
    EXECUTE pg_catalog.format('SET LOCAL ROLE %I', probe.role_name);
    IF current_user <> probe.role_name THEN
      RAISE EXCEPTION 'fixture did not switch to %', probe.role_name;
    END IF;
    FOREACH relation_name IN ARRAY ARRAY['web_browser_authorities', 'web_browser_continuations']
    LOOP
      IF revoked AND NOT probe.is_web THEN
        BEGIN
          EXECUTE pg_catalog.format('SELECT %s FROM public.%I LIMIT 0', probe.browser_columns, relation_name);
          RAISE EXCEPTION '% unexpectedly read % after revoke', probe.role_name, relation_name;
        EXCEPTION WHEN insufficient_privilege THEN
          NULL;
        END;
      ELSE
        EXECUTE pg_catalog.format('SELECT %s FROM public.%I LIMIT 0', probe.browser_columns, relation_name);
        IF probe.is_web THEN
          EXECUTE pg_catalog.format('UPDATE public.%I SET binding_hash = binding_hash WHERE false', relation_name);
        END IF;
      END IF;
    END LOOP;
    IF revoked AND probe.control_column IS NOT NULL THEN
      EXECUTE pg_catalog.format('SELECT %I FROM public.browser_acl_matrix_control', probe.control_column) INTO marker;
      IF marker IS DISTINCT FROM probe.control_value THEN
        RAISE EXCEPTION '% lost its unrelated SELECT', probe.role_name;
      END IF;
    END IF;
    RESET ROLE;
  END LOOP;
END
$$;

SELECT pg_temp.check_browser_acl(false);
\ir 0392.sql
SELECT pg_temp.check_browser_acl(true);
ROLLBACK;

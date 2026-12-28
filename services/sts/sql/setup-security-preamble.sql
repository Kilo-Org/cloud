-- Shared transaction-local security preamble for the operator-run database setup scripts
-- (`setup-lease-issuer-app.sql`, `setup-lease-issuer-uts.sql`, and
-- `setup-internal-read-proxy.sql`). Include with `\ir` inside an already-open transaction whose
-- `search_path` is pinned to `pg_catalog` (or `pg_catalog, pg_temp`) and whose timeouts are set,
-- after unconditionally setting `\set setup_secret_env <allowed-env-var>`.
--
-- The password is never interpolated into SQL: it is read with client-side `\copy` into a
-- transaction-local table, then handed to role-creation statements as a column value. Statement,
-- duration, sample and audit logging therefore cannot capture it. Before it is read, every
-- logging path that could still record a statement is disabled when it is unsafe and then
-- verified, failing closed: an unsafe setting this session cannot change (including for lack
-- of privilege) aborts setup before the password is read.

\if :{?setup_secret_env}
\else
  \echo 'Include this shared preamble from a setup script after setting setup_secret_env'
  DO $$ BEGIN RAISE EXCEPTION 'setup_secret_env is required'; END $$;
\endif

-- Disable logging only when unsafe, so a non-superuser `postgres` (CI, managed platforms)
-- still works when the server already logs nothing. An unsafe setting the session cannot change
-- fails closed before the password is read.
DO $$
DECLARE
  v text;
BEGIN
  IF pg_catalog.current_setting('log_statement') <> 'none' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_statement = ''none''';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_statement=% cannot be disabled by %',
        pg_catalog.current_setting('log_statement'), session_user;
    END;
  END IF;
  v := pg_catalog.current_setting('log_min_duration_statement');
  IF v <> '-1' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_min_duration_statement = -1';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_min_duration_statement=% cannot be disabled', v;
    END;
  END IF;
  v := pg_catalog.current_setting('log_min_duration_sample');
  -- The sample rate only applies to statements eligible for duration sampling. Either setting
  -- being fully disabling is enough, so a non-superuser with rate 0 never needs a SET.
  IF v <> '-1' AND pg_catalog.current_setting('log_statement_sample_rate') <> '0' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_min_duration_sample = -1';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_min_duration_sample=% cannot be disabled', v;
    END;
  END IF;
  v := pg_catalog.current_setting('log_parameter_max_length_on_error');
  IF v <> '0' THEN
    BEGIN
      EXECUTE 'SET LOCAL log_parameter_max_length_on_error = 0';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'log_parameter_max_length_on_error=% cannot be disabled', v;
    END;
  END IF;
  -- pg_stat_statements can record utility statement text, including the password-bearing
  -- CREATE/ALTER ROLE below. Nothing is tracked while `track = none`.
  -- `top` (the stock default) records only top-level statements, so the nested CREATE ROLE /
  -- ALTER ROLE inside the DO block below is not tracked. Only `all` with utility tracking on
  -- captures it.
  IF pg_catalog.current_setting('pg_stat_statements.track', true) = 'all'
    AND COALESCE(pg_catalog.current_setting('pg_stat_statements.track_utility', true), 'off') = 'on'
  THEN
    BEGIN
      EXECUTE 'SET LOCAL pg_stat_statements.track = none';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'pg_stat_statements.track=all cannot be disabled';
    END;
  END IF;
  IF pg_catalog.current_setting('debug_print_parse') <> 'off' THEN
    BEGIN
      EXECUTE 'SET LOCAL debug_print_parse = off';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'debug_print_parse=% cannot be disabled',
        pg_catalog.current_setting('debug_print_parse');
    END;
  END IF;
  IF pg_catalog.current_setting('debug_print_rewritten') <> 'off' THEN
    BEGIN
      EXECUTE 'SET LOCAL debug_print_rewritten = off';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'debug_print_rewritten=% cannot be disabled',
        pg_catalog.current_setting('debug_print_rewritten');
    END;
  END IF;
  IF pg_catalog.current_setting('debug_print_plan') <> 'off' THEN
    BEGIN
      EXECUTE 'SET LOCAL debug_print_plan = off';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'debug_print_plan=% cannot be disabled',
        pg_catalog.current_setting('debug_print_plan');
    END;
  END IF;
  -- auto_explain only logs when its threshold permits it and its sample rate is non-zero;
  -- verbosity does not matter at log_min_duration = -1, so leave it untouched.
  IF pg_catalog.current_setting('auto_explain.log_min_duration', true) IS NOT NULL
    AND pg_catalog.current_setting('auto_explain.log_min_duration') <> '-1'
    AND COALESCE(pg_catalog.current_setting('auto_explain.sample_rate', true), '1')::numeric > 0
  THEN
    BEGIN
      EXECUTE 'SET LOCAL auto_explain.log_min_duration = -1';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'auto_explain.log_min_duration=% cannot be disabled',
        pg_catalog.current_setting('auto_explain.log_min_duration');
    END;
  END IF;
  IF pg_catalog.current_setting('pgaudit.log', true) IS NOT NULL
    AND pg_catalog.current_setting('pgaudit.log') <> 'none' THEN
    BEGIN
      -- Supautils' utility-command hook permits this form; set_config is refused there.
      EXECUTE 'SET LOCAL pgaudit.log = ''none''';
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION 'pgaudit.log=% cannot be disabled',
        pg_catalog.current_setting('pgaudit.log');
    END;
  END IF;
END
$$;

-- Fail closed: verify the session state before the password is read.
DO $$
BEGIN
  IF pg_catalog.current_setting('log_statement') <> 'none' THEN
    RAISE EXCEPTION 'statement logging is enabled (log_statement=%)',
      pg_catalog.current_setting('log_statement');
  END IF;
  IF pg_catalog.current_setting('log_min_duration_statement') <> '-1' THEN
    RAISE EXCEPTION 'duration logging is enabled (log_min_duration_statement=%)',
      pg_catalog.current_setting('log_min_duration_statement');
  END IF;
  IF pg_catalog.current_setting('log_min_duration_sample') <> '-1'
    AND pg_catalog.current_setting('log_statement_sample_rate') <> '0' THEN
    RAISE EXCEPTION 'sampled duration logging is enabled (log_min_duration_sample=%)',
      pg_catalog.current_setting('log_min_duration_sample');
  END IF;
  IF pg_catalog.current_setting('log_parameter_max_length_on_error') <> '0' THEN
    RAISE EXCEPTION 'error parameter logging is enabled (log_parameter_max_length_on_error=%)',
      pg_catalog.current_setting('log_parameter_max_length_on_error');
  END IF;
  IF pg_catalog.current_setting('pg_stat_statements.track', true) = 'all'
    AND COALESCE(pg_catalog.current_setting('pg_stat_statements.track_utility', true), 'off') = 'on'
  THEN
    RAISE EXCEPTION 'pg_stat_statements tracks nested utility statements (track=all, track_utility=on)';
  END IF;
  IF pg_catalog.current_setting('debug_print_parse') <> 'off' THEN
    RAISE EXCEPTION 'utility parse trees are logged (debug_print_parse=%)',
      pg_catalog.current_setting('debug_print_parse');
  END IF;
  IF pg_catalog.current_setting('debug_print_rewritten') <> 'off' THEN
    RAISE EXCEPTION 'rewritten parse trees are logged (debug_print_rewritten=%)',
      pg_catalog.current_setting('debug_print_rewritten');
  END IF;
  IF pg_catalog.current_setting('debug_print_plan') <> 'off' THEN
    RAISE EXCEPTION 'execution plans are logged (debug_print_plan=%)',
      pg_catalog.current_setting('debug_print_plan');
  END IF;
  IF pg_catalog.current_setting('auto_explain.log_min_duration', true) IS NOT NULL
    AND pg_catalog.current_setting('auto_explain.log_min_duration') <> '-1'
    AND COALESCE(pg_catalog.current_setting('auto_explain.sample_rate', true), '1')::numeric > 0
  THEN
    RAISE EXCEPTION 'auto_explain is enabled (log_min_duration=%)',
      pg_catalog.current_setting('auto_explain.log_min_duration');
  END IF;
  IF COALESCE(pg_catalog.current_setting('pgaudit.log', true), 'none') <> 'none' THEN
    RAISE EXCEPTION 'pgaudit logging is enabled (pgaudit.log=%)',
      pg_catalog.current_setting('pgaudit.log');
  END IF;
END
$$;

-- Expose only the allowlisted caller-selected environment variable name to the client-side
-- loader below; the password itself never enters SQL text, a GUC, or a query parameter.
\setenv KILO_SETUP_SECRET_ENV :setup_secret_env
CREATE TEMP TABLE kilo_setup_secret (password text NOT NULL) ON COMMIT DROP;
\copy kilo_setup_secret (password) FROM PROGRAM 'S="$KILO_SETUP_SECRET_ENV"; case "$S" in KILO_LEASE_ISSUER_PASSWORD) P="$KILO_LEASE_ISSUER_PASSWORD";; KILO_INTERNAL_READ_PROXY_PASSWORD) P="$KILO_INTERNAL_READ_PROXY_PASSWORD";; *) exit 22;; esac; case "$P" in ""|*[!A-Za-z0-9._~+/=-]*) exit 22;; esac; L=${#P}; [ "$L" -ge 32 ] || exit 22; printf "PGCOPY\n\377\r\n\0"; printf "\0\0\0\0\0\0\0\0"; printf "\0\1"; printf "\\$(printf "%03o" $(( (L>>24)&255 )))\\$(printf "%03o" $(( (L>>16)&255 )))\\$(printf "%03o" $(( (L>>8)&255 )))\\$(printf "%03o" $(( L&255 )))"; printf "%s" "$P"; printf "\377\377"' WITH (FORMAT binary)

-- The password stays only in the transaction-local temp table: no GUC and no parameterized
-- query carries it, so plan/explain logging cannot substitute it as a bound constant.

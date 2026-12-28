-- Idempotent, fail-closed, PostgreSQL 15 and 17 safe setup for the dedicated read-only login used
-- by `services/internal-read-proxy` on the main application database.
--
-- Run as `postgres` against the primary database using PG* environment variables and a 0600
-- PGPASSFILE (never pass passwords on argv and never paste into the Supabase Dashboard SQL editor).
-- Load `KILO_INTERNAL_READ_PROXY_PASSWORD` from a 0600 env file rather than an inline shell arg:
--
--   set -a; . "$HOME/.config/kilo/irp-role.env"; set +a
--   PGHOST=<primary-host> PGPORT=5432 PGDATABASE=postgres PGUSER=postgres \
--   PGSSLMODE=verify-full PGSSLROOTCERT=services/uts/scripts/ca-bundle.pem \
--   PGPASSFILE="$pgpass" \
--     psql -X -v ON_ERROR_STOP=1 -v owner_role=kilocode_app \
--       -f services/sts/sql/setup-internal-read-proxy.sql
--
-- Security model:
-- - Creates/verifies `kilocode_internal_read_proxy` (`LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
--   NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 6`) with zero role memberships and
--   zero owned objects.
-- - Sets read-only and timeout defaults (`default_transaction_read_only = on`,
--   `statement_timeout = '30s'`, `lock_timeout = '5s'`, `idle_in_transaction_session_timeout = '30s'`,
--   `search_path = public`). Note: session defaults are defense-in-depth; the Worker also enforces
--   `BEGIN TRANSACTION READ ONLY` and `SET LOCAL` timeouts per query, and Postgres enforces table
--   and column SELECT-only grants.
-- - Grants `SELECT` on top-level base and partitioned tables (`relkind IN ('r', 'p') AND NOT
--   relispartition`) in `public`, EXCEPT an explicit denylist of all auth, session, passkey, OAuth,
--   BYOK/BYOC, share-token, IP/fingerprint, credential, signing-key cleanup, webhook, payment-instrument, export,
--   the column-excluded tables (`kilocode_users`, `organizations`, `auto_top_up_configs`,
--   `credit_transactions`, `security_analysis_queue`, `security_advisor_scans`,
--   `security_remediation_attempts`, `agent_briefing_snapshots`, `cli_sessions_v2`,
--   `anthropic_user_profile_deletions`, `stripe_early_fraud_warning_cases`,
--   `stripe_dispute_cases`, `stripe_service_fee_assessments`, `impact_advocate_participants`,
--   `impact_advocate_registration_attempts`, `impact_attribution_touches`, `user_affiliate_events`,
--   `impact_advocate_reward_redemptions`, `impact_conversion_reports`, `platform_integrations`,
--   `bouncer_credit_event_outbox`, `bouncer_usage_event_outbox`, `organization_audit_logs`,
--   `security_audit_log`, `kiloclaw_admin_audit_logs`, `admin_action_audit_logs`,
--   `analytics_event_outbox`, `spend_alert_deliveries`, `maintenance_window_notifications`,
--   `kiloclaw_instances`, `contributor_champion_contributors`, `contributor_champion_events`,
--   `model_eval_ingestions`, `blacklisted_domains_settings`, `cloud_agent_feedback`,
--   `app_reported_messages`, `code_review_feedback_events`, `code_review_memory_proposals`,
--   `security_findings`, `user_feedback`, `user_admin_notes`, `agent_environment_profile_instructions`,
--   `agent_environment_profile_skills`, `agent_environment_profile_agents`,
--   `agent_environment_profile_kilo_commands`, `kilo_pass_audit_log`, `kilo_pass_org_audit_records`,
--   `organization_guardrails`, `organization_modes`, `code_indexing_search`, `agent_configs`,
--   `ai_gateway_config`, `cli_sessions`, `cloud_agent_worktrees`, `cloud_agent_pr_watches`,
--   `todo_lists`, `todo_items`,
--   `cloud_agent_pending_uploads`, `github_branch_pull_requests`, `security_remediations`,
--   `security_agent_commands`, `agent_environment_profile_commands`, `cloud_agent_environments`,
--   `kiloclaw_subscription_change_log`, `user_notification_history`, `container_usage_interval`,
--   `operation_ledgers`, `content_moderation_reports`), which receive explicit column-level `SELECT`
--   grants excluding denylisted columns. Child partitions receive no
--   direct grants (reads through granted parents inherit parent ACLs, and partitions of excluded
--   parents such as `webhook_events_v2` stay unreadable even when queried directly).
-- - Explicitly revokes both table-level AND column-level grants before re-granting so re-running
--   cleanly removes any newly excluded column.
-- - Grants ZERO privileges on views, materialized views, foreign tables, sequences, functions, or
--   any non-system schema outside `public`.
-- - Fails closed and rolls back if any excluded table, partition of an excluded table, excluded
--   column, write privilege, view/sequence privilege, non-public schema privilege (except Supabase
--   `pgsodium`'s default PUBLIC USAGE with zero relation/sequence privileges and an explicit 3-signature
--   allowlist of Supabase's read-only `pgsodium` SECURITY DEFINER metadata readers pinned by full `regprocedure`),
--   PUBLIC default ACL, direct database TEMP grant, or unpinned callable SECURITY DEFINER routine
--   is reachable by `kilocode_internal_read_proxy` (directly or through `PUBLIC`).
-- Never run with `psql -a` or `-e`. Re-running rotates the password and refreshes grants cleanly.

\set ON_ERROR_STOP 1

\if :{?owner_role}
\else
  \echo 'Pass -v owner_role=<existing NOLOGIN owner role> (e.g. -v owner_role=kilocode_app)'
  DO $$ BEGIN RAISE EXCEPTION 'owner_role variable is required'; END $$;
\endif

\if :{?proxy_role}
\else
  \set proxy_role kilocode_internal_read_proxy
\endif

\if :{?proxy_password}
\else
  \getenv proxy_password KILO_INTERNAL_READ_PROXY_PASSWORD
\endif

\if :{?proxy_password}
\else
  \echo 'Set KILO_INTERNAL_READ_PROXY_PASSWORD in the environment'
  DO $$ BEGIN RAISE EXCEPTION 'KILO_INTERNAL_READ_PROXY_PASSWORD is not set'; END $$;
\endif

BEGIN;

-- Pin name resolution to the system catalog: this script runs as `postgres` on a database
-- whose `public` schema the app roles can write, so no call may resolve through it. App
-- objects are named with an explicit schema; temp tables resolve through `pg_temp`.
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Disable statement/duration/parameter/utility logging before reading the password.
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
    EXECUTE 'SET LOCAL debug_print_parse = off';
  END IF;
  IF pg_catalog.current_setting('debug_print_rewritten') <> 'off' THEN
    EXECUTE 'SET LOCAL debug_print_rewritten = off';
  END IF;
  IF pg_catalog.current_setting('debug_print_plan') <> 'off' THEN
    EXECUTE 'SET LOCAL debug_print_plan = off';
  END IF;
  IF pg_catalog.current_setting('auto_explain.log_min_duration', true) IS NOT NULL
    AND pg_catalog.current_setting('auto_explain.log_min_duration') <> '-1'
    AND COALESCE(pg_catalog.current_setting('auto_explain.sample_rate', true), '1')::numeric > 0
  THEN
    EXECUTE 'SET LOCAL auto_explain.log_min_duration = -1';
  END IF;
  IF pg_catalog.current_setting('pgaudit.log', true) IS NOT NULL
    AND pg_catalog.current_setting('pgaudit.log') <> 'none' THEN
    EXECUTE 'SET LOCAL pgaudit.log = ''none''';
  END IF;
END
$$;

-- Fail closed: confirm unsafe logging is off before ingesting the secret.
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
  IF pg_catalog.current_setting('log_parameter_max_length_on_error') <> '0' THEN
    RAISE EXCEPTION 'error parameter logging is enabled';
  END IF;
  IF COALESCE(pg_catalog.current_setting('pgaudit.log', true), 'none') <> 'none' THEN
    RAISE EXCEPTION 'pgaudit logging is enabled';
  END IF;
END
$$;

CREATE TEMP TABLE kilo_irp_secret (password text NOT NULL) ON COMMIT DROP;
\copy kilo_irp_secret (password) FROM PROGRAM 'P="$KILO_INTERNAL_READ_PROXY_PASSWORD"; case "$P" in ""|*[!A-Za-z0-9._~+/=-]*) exit 22;; esac; L=${#P}; [ "$L" -ge 32 ] || exit 22; printf "PGCOPY\n\377\r\n\0"; printf "\0\0\0\0\0\0\0\0"; printf "\0\1"; printf "\\$(printf "%03o" $(( (L>>24)&255 )))\\$(printf "%03o" $(( (L>>16)&255 )))\\$(printf "%03o" $(( (L>>8)&255 )))\\$(printf "%03o" $(( L&255 )))"; printf "%s" "$P"; printf "\377\377"' WITH (FORMAT binary)

SELECT FROM pg_catalog.set_config('kilo_irp.owner_role', :'owner_role', true);
SELECT FROM pg_catalog.set_config('kilo_irp.proxy_role', :'proxy_role', true);

-- Shared exclusion definitions stored in transaction-local temp tables so the grant phase and
-- fail-closed verification phase read the exact same source of truth.
CREATE TEMP TABLE kilo_irp_excluded_tables (relname text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO kilo_irp_excluded_tables (relname) VALUES
  -- Auth, sessions, passkeys, magic links, browser authorities, step-up, native attestation
  ('user_auth_provider'),
  ('pending_auth_links'),
  ('magic_link_tokens'),
  ('passkey_challenges'),
  ('passkey_credentials'),
  ('passkey_management_authorizations'),
  ('passkey_sign_in_tickets'),
  ('session_step_up_challenges'),
  ('session_step_up_proofs'),
  ('device_auth_requests'),
  ('device_refresh_tokens'),
  ('device_sessions'),
  ('legacy_device_auth_issuance'),
  ('app_shell_handoff_tokens'),
  ('native_admission_challenges'),
  ('native_attested_keys'),
  ('user_sign_in_contexts'),
  ('web_browser_authorities'),
  ('web_browser_continuations'),
  ('web_session_signout_attempts'),
  ('web_session_revoked_sessions'),
  ('uts_guided_subject_reservations'),
  ('auth_audit_logs'),
  ('stytch_fingerprints'),
  -- Bearer share-token tables and raw IP / TLS fingerprint tables
  ('shared_cloud_agent_sessions'),
  ('shared_cli_sessions'),
  ('http_ip'),
  ('anonymous_safety_identifiers'),
  ('ja4_digest'),
  -- Third-party OAuth, API keys, BYOK/BYOC, custom LLM credentials, env vars, coding plan keys
  ('byok_api_keys'),
  ('byoc_connections'),
  ('custom_llm2'),
  ('coding_plan_key_inventory'),
  ('platform_oauth_credentials'),
  ('platform_access_token_credentials'),
  ('github_signing_key_cleanups'),
  ('oauth_refresh_exchange_leases'),
  ('provider_oauth_attempts'),
  ('slack_oauth_credentials'),
  ('user_github_app_tokens'),
  ('user_github_forge_grants'),
  ('github_install_states'),
  ('github_connection_attempts'),
  ('bitbucket_code_review_grants'),
  ('bitbucket_grant_retirement_intents'),
  ('claude_billing_connection_grants'),
  ('claude_billing_connections'),
  ('openai_chatgpt_connections'),
  ('kiloclaw_google_oauth_connections'),
  ('kiloclaw_access_codes'),
  ('user_deletion_provider_credentials'),
  ('agent_environment_profile_vars'),
  ('agent_environment_profile_mcp_servers'),
  ('cloud_agent_environment_vars'),
  ('cloud_agent_environment_setup_runs'),
  ('platform_bot_grants'),
  ('work_grant_root_retirements'),
  -- Webhooks, push/activity tokens, invitations, payment instruments, support grants, exports, logs
  ('webhook_events'),
  ('webhook_events_v2'),
  ('webhook_event_signatures'),
  ('github_installation_webhook_receipts'),
  ('cloud_agent_webhook_triggers'),
  ('user_push_tokens'),
  ('user_activity_tokens'),
  ('organization_invitations'),
  ('payment_methods'),
  ('kilo_pass_welcome_promo_payment_fingerprint_claims'),
  ('kilo_pass_store_purchases'),
  ('kilo_pass_store_events'),
  ('support_access_grants'),
  ('support_access_grant_events'),
  ('user_data_exports'),
  ('user_data_export_parts'),
  ('user_data_export_outbox'),
  ('user_data_export_object_deletions'),
  ('external_side_effect_outbox'),
  ('api_request_log_2'),
  ('transactional_email_log'),
  ('kiloclaw_email_log'),
  ('deleted_user_email_tombstones'),
  ('blocked_openai_identities'),
  -- Inbound email routing addresses and personal profile enrichment
  ('kiloclaw_inbound_email_aliases'),
  ('kiloclaw_inbound_email_reserved_aliases'),
  ('enrichment_data'),
  -- Customer content: raw prompts/CLI output, bot messages/tool steps, and user-uploaded avatars
  ('kiloclaw_cli_runs'),
  ('cloud_agent_code_reviews'),
  ('slack_bot_requests'),
  ('bot_requests'),
  ('bot_request_cloud_agent_sessions'),
  ('user_avatars'),
  -- Privacy deletion intake/operations and read-proxy revocation operations
  ('user_deletion_requests'),
  ('user_deletion_steps'),
  ('user_deletion_audit_events'),
  ('user_deletion_activity'),
  ('internal_read_proxy_revocations');

CREATE TEMP TABLE kilo_irp_excluded_columns (
  relname text NOT NULL,
  attname text NOT NULL,
  PRIMARY KEY (relname, attname)
) ON COMMIT DROP;
INSERT INTO kilo_irp_excluded_columns (relname, attname) VALUES
  ('kilocode_users', 'api_token_pepper'),
  ('kilocode_users', 'google_user_email'),
  ('kilocode_users', 'google_user_name'),
  ('kilocode_users', 'google_user_image_url'),
  ('kilocode_users', 'hosted_domain'),
  ('kilocode_users', 'normalized_email'),
  ('kilocode_users', 'email_domain'),
  ('kilocode_users', 'stripe_customer_id'),
  ('kilocode_users', 'web_session_pepper'),
  ('kilocode_users', 'app_store_account_token'),
  ('kilocode_users', 'anthropic_user_profile_id'),
  ('kilocode_users', 'openrouter_upstream_safety_identifier'),
  ('kilocode_users', 'openrouter_downstream_safety_identifier'),
  ('kilocode_users', 'vercel_downstream_safety_identifier'),
  ('kilocode_users', 'signup_ip'),
  ('organizations', 'settings'),
  ('organizations', 'anthropic_user_profile_id'),
  ('organizations', 'stripe_customer_id'),
  ('stripe_early_fraud_warning_cases', 'stripe_customer_id'),
  ('stripe_dispute_cases', 'stripe_customer_id'),
  ('stripe_service_fee_assessments', 'stripe_customer_id'),
  ('impact_advocate_participants', 'contact_email'),
  ('impact_advocate_registration_attempts', 'opaque_cookie_value'),
  ('impact_advocate_registration_attempts', 'request_payload'),
  ('impact_advocate_registration_attempts', 'response_payload'),
  ('impact_attribution_touches', 'opaque_tracking_value'),
  ('user_affiliate_events', 'payload_json'),
  ('impact_advocate_reward_redemptions', 'request_payload'),
  ('impact_advocate_reward_redemptions', 'lookup_response_payload'),
  ('impact_advocate_reward_redemptions', 'redeem_response_payload'),
  ('impact_conversion_reports', 'request_payload'),
  ('impact_conversion_reports', 'response_payload'),
  ('auto_top_up_configs', 'stripe_payment_method_id'),
  ('credit_transactions', 'stripe_payment_id'),
  ('security_analysis_queue', 'claim_token'),
  ('cli_sessions_v2', 'public_id'),
  ('cli_sessions_v2', 'briefing_excerpt'),
  ('anthropic_user_profile_deletions', 'user_profile_id'),
  ('security_advisor_scans', 'public_ip'),
  ('security_remediation_attempts', 'claim_token'),
  ('security_remediation_attempts', 'callback_attempt_token_hash'),
  ('security_remediation_attempts', 'final_assistant_message'),
  ('security_remediation_attempts', 'structured_result'),
  ('security_remediation_attempts', 'validation_evidence'),
  ('security_remediation_attempts', 'risk_notes'),
  ('agent_briefing_snapshots', 'facts'),
  ('agent_briefing_snapshots', 'summary'),
  -- Credentials and personal data in integration and delivery payloads.
  ('platform_integrations', 'metadata'),
  ('bouncer_credit_event_outbox', 'payload'),
  ('bouncer_usage_event_outbox', 'payload'),
  -- Audit text and unstructured fields can also include actor or target PII.
  ('organization_audit_logs', 'actor_email'),
  ('organization_audit_logs', 'actor_name'),
  ('organization_audit_logs', 'message'),
  ('organization_audit_logs', 'details'),
  ('security_audit_log', 'actor_email'),
  ('security_audit_log', 'actor_name'),
  ('security_audit_log', 'before_state'),
  ('security_audit_log', 'after_state'),
  ('security_audit_log', 'metadata'),
  ('kiloclaw_admin_audit_logs', 'actor_email'),
  ('kiloclaw_admin_audit_logs', 'actor_name'),
  ('kiloclaw_admin_audit_logs', 'message'),
  ('kiloclaw_admin_audit_logs', 'metadata'),
  ('admin_action_audit_logs', 'actor_email'),
  ('admin_action_audit_logs', 'actor_name'),
  ('admin_action_audit_logs', 'message'),
  ('admin_action_audit_logs', 'metadata'),
  ('analytics_event_outbox', 'distinct_id'),
  ('spend_alert_deliveries', 'recipients'),
  ('maintenance_window_notifications', 'recipient'),
  ('kiloclaw_instances', 'admin_size_override'),
  ('contributor_champion_contributors', 'manual_email'),
  ('contributor_champion_events', 'github_author_email'),
  ('model_eval_ingestions', 'promoted_by_email'),
  ('blacklisted_domains_settings', 'updated_by_email'),
  -- Customer content, including user-controlled keys in report signatures and feedback context.
  ('cloud_agent_feedback', 'recent_messages'),
  ('cloud_agent_feedback', 'feedback_text'),
  ('app_reported_messages', 'message'),
  ('app_reported_messages', 'signature'),
  ('code_review_feedback_events', 'reply_excerpt'),
  ('code_review_feedback_events', 'kilo_comment_excerpt'),
  ('code_review_memory_proposals', 'proposed_markdown'),
  ('code_review_memory_proposals', 'evidence'),
  ('code_review_memory_proposals', 'rationale'),
  ('security_findings', 'analysis'),
  ('security_findings', 'raw_data'),
  ('user_feedback', 'feedback_text'),
  ('user_feedback', 'context_json'),
  ('user_admin_notes', 'note_content'),
  ('agent_environment_profile_instructions', 'content'),
  ('agent_environment_profile_skills', 'raw_markdown'),
  ('agent_environment_profile_skills', 'files'),
  ('agent_environment_profile_agents', 'config'),
  ('agent_environment_profile_kilo_commands', 'template'),
  -- Customer content, object keys, and sensitive URLs in the remaining column-excluded tables.
  ('kilocode_users', 'linkedin_url'),
  ('kilocode_users', 'github_url'),
  ('kilo_pass_audit_log', 'payload_json'),
  ('kilo_pass_org_audit_records', 'before_json'),
  ('kilo_pass_org_audit_records', 'after_json'),
  ('organization_guardrails', 'config'),
  ('organization_modes', 'config'),
  ('code_indexing_search', 'query'),
  ('code_indexing_search', 'metadata'),
  ('agent_configs', 'config'),
  ('ai_gateway_config', 'config'),
  ('model_eval_ingestions', 'promotion_note'),
  ('code_review_memory_proposals', 'change_request_url'),
  ('cli_sessions', 'api_conversation_history_blob_url'),
  ('cli_sessions', 'task_metadata_blob_url'),
  ('cli_sessions', 'ui_messages_blob_url'),
  ('cli_sessions', 'git_state_blob_url'),
  ('cli_sessions', 'git_url'),
  ('cloud_agent_worktrees', 'git_url'),
  ('cli_sessions_v2', 'git_url'),
  ('cli_sessions_v2', 'pr_url'),
  ('cli_sessions_v2', 'live_summary'),
  ('cloud_agent_pr_watches', 'repo_url'),
  ('todo_lists', 'git_url'),
  ('todo_items', 'notes'),
  ('cloud_agent_pending_uploads', 'object_key'),
  ('github_branch_pull_requests', 'git_url'),
  ('github_branch_pull_requests', 'pr_url'),
  ('security_findings', 'dependabot_html_url'),
  ('security_remediations', 'pr_url'),
  ('security_remediations', 'outcome_summary'),
  ('security_remediation_attempts', 'pr_url'),
  ('security_agent_commands', 'result_metadata'),
  ('security_audit_log', 'finding_snapshot'),
  ('agent_environment_profile_commands', 'command'),
  ('cloud_agent_environments', 'gitlab_clone_url'),
  ('cloud_agent_environments', 'commands'),
  ('cloud_agent_environments', 'start_commands'),
  ('agent_environment_profile_skills', 'source_url'),
  ('kiloclaw_subscription_change_log', 'before_state'),
  ('kiloclaw_subscription_change_log', 'after_state'),
  ('user_notification_history', 'payload'),
  ('user_notification_history', 'i18n_params'),
  ('user_notification_history', 'fallback_title'),
  ('user_notification_history', 'fallback_body'),
  ('spend_alert_deliveries', 'payload'),
  ('container_usage_interval', 'metadata'),
  ('operation_ledgers', 'canonical_result'),
  ('analytics_event_outbox', 'properties'),
  ('content_moderation_reports', 'context_json'),
  ('stripe_service_fee_assessments', 'metadata');
-- 1. Validate caller, owner role, password, and create/update the read-only proxy role.
DO $$
DECLARE
  owner_role text := pg_catalog.current_setting('kilo_irp.owner_role');
  proxy_role text := pg_catalog.current_setting('kilo_irp.proxy_role');
  pw text;
  pg_ver int := pg_catalog.current_setting('server_version_num')::int;
  owner_oid oid;
  owner_attrs record;
  proxy_oid oid;
  proxy_attrs record;
  rel record;
  col_list text;
  granted_inherit boolean := false;
  granted_standalone boolean := false;
  had_self_grant boolean;
  member_count int;
  owned_count int;
  default_acl_count int;
  state text;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'setup-internal-read-proxy.sql must be run as postgres, not %', session_user;
  END IF;
  IF proxy_role IN ('postgres', 'supabase_admin', owner_role) THEN
    RAISE EXCEPTION 'proxy_role % collides with reserved or owner role', proxy_role;
  END IF;
  SELECT password INTO STRICT pw FROM kilo_irp_secret;
  IF pw !~ '^[A-Za-z0-9._~+/=-]{32,}$' THEN
    RAISE EXCEPTION 'KILO_INTERNAL_READ_PROXY_PASSWORD must be 32+ characters from [A-Za-z0-9._~+/=-]';
  END IF;

  owner_oid := to_regrole(owner_role)::oid;
  IF owner_oid IS NULL THEN
    RAISE EXCEPTION 'owner_role % does not exist', owner_role;
  END IF;
  SELECT rolcanlogin, rolsuper, rolbypassrls, rolreplication, rolcreaterole, rolcreatedb
  INTO STRICT owner_attrs
  FROM pg_catalog.pg_roles
  WHERE oid = owner_oid;
  IF owner_attrs.rolcanlogin
    OR owner_attrs.rolsuper
    OR owner_attrs.rolbypassrls
    OR owner_attrs.rolreplication
    OR owner_attrs.rolcreaterole
    OR owner_attrs.rolcreatedb THEN
    RAISE EXCEPTION 'owner_role % has unexpected privilege attributes', owner_role;
  END IF;

  -- Create or rotate password on the dedicated proxy login. Catch both query_canceled and OTHERS
  -- so the dynamic statement text never surfaces in server error messages.
  BEGIN
    IF to_regrole(proxy_role) IS NULL THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6 PASSWORD %L',
        proxy_role, pw
      );
    ELSE
      EXECUTE pg_catalog.format(
        'ALTER ROLE %I LOGIN NOINHERIT CONNECTION LIMIT 6 PASSWORD %L',
        proxy_role, pw
      );
    END IF;
  EXCEPTION
    WHEN query_canceled THEN
      RAISE EXCEPTION 'proxy role % setup was canceled', proxy_role USING ERRCODE = '57014';
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
      RAISE EXCEPTION 'proxy role % setup failed (SQLSTATE %)', proxy_role, btrim(state)
        USING ERRCODE = state;
  END;

  SELECT oid, rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit, rolcanlogin
  INTO STRICT proxy_attrs
  FROM pg_catalog.pg_roles
  WHERE rolname = proxy_role;
  proxy_oid := proxy_attrs.oid;
  IF proxy_attrs.rolsuper
    OR proxy_attrs.rolreplication
    OR proxy_attrs.rolbypassrls
    OR proxy_attrs.rolcreaterole
    OR proxy_attrs.rolcreatedb
    OR proxy_attrs.rolinherit
    OR NOT proxy_attrs.rolcanlogin THEN
    RAISE EXCEPTION 'proxy role % has unexpected privilege attributes', proxy_role;
  END IF;

  SELECT count(*) INTO member_count
  FROM pg_catalog.pg_auth_members
  WHERE member = proxy_oid;
  IF member_count > 0 THEN
    RAISE EXCEPTION 'proxy role % holds % role membership(s); revoke them first', proxy_role, member_count;
  END IF;

  SELECT count(*) INTO owned_count
  FROM pg_catalog.pg_shdepend
  WHERE refobjid = proxy_oid AND deptype = 'o';
  IF owned_count > 0 THEN
    RAISE EXCEPTION 'proxy role % owns % object(s); reassign them first', proxy_role, owned_count;
  END IF;

  -- Fail closed on any default ACL granting privileges to proxy_role OR PUBLIC (other than the
  -- stock `REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` which carries no grantee=0 grant entry).
  SELECT count(*) INTO default_acl_count
  FROM pg_catalog.pg_default_acl d
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) acl
  WHERE acl.grantee IN (proxy_oid, 0);
  IF default_acl_count > 0 THEN
    RAISE EXCEPTION 'default ACL grants exist for % or PUBLIC (% entries); revoke them first',
      proxy_role, default_acl_count;
  END IF;

  -- Session defaults for defense in depth (enforced again per transaction by the Worker).
  EXECUTE pg_catalog.format('ALTER ROLE %I SET default_transaction_read_only = on', proxy_role);
  EXECUTE pg_catalog.format('ALTER ROLE %I SET statement_timeout = %L', proxy_role, '30s');
  EXECUTE pg_catalog.format('ALTER ROLE %I SET lock_timeout = %L', proxy_role, '5s');
  EXECUTE pg_catalog.format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', proxy_role, '30s');
  EXECUTE pg_catalog.format('ALTER ROLE %I SET search_path = public', proxy_role);

  -- On PG 16+, temporarily inherit `owner_role` if `postgres` lacks USAGE on it so GRANT/REVOKE
  -- on owner-owned tables succeeds, then restore the exact membership state.
  IF pg_ver >= 160000 AND NOT pg_catalog.pg_has_role('postgres', owner_role, 'USAGE') THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members
      WHERE roleid = owner_oid
        AND member = 'postgres'::regrole
        AND grantor = 'postgres'::regrole
    ) INTO had_self_grant;
    IF had_self_grant THEN
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE', owner_role);
      granted_inherit := true;
    ELSE
      EXECUTE pg_catalog.format('GRANT %I TO postgres WITH INHERIT TRUE, SET FALSE', owner_role);
      granted_standalone := true;
    END IF;
  END IF;

  -- Clean slate: revoke database, schema, table, sequence, routine, AND existing column-level
  -- grants so re-running automatically revokes any newly excluded table or column.
  EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), proxy_role);
  EXECUTE pg_catalog.format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), proxy_role);

  FOR rel IN
    SELECT DISTINCT c.oid, c.oid::regclass AS fqname
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
    WHERE n.nspname = 'public'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND acl.grantee = proxy_oid
  LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
    INTO col_list
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = rel.oid
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attacl IS NOT NULL;
    IF col_list IS NOT NULL THEN
      EXECUTE pg_catalog.format('REVOKE ALL (%s) ON TABLE %s FROM %I', col_list, rel.fqname, proxy_role);
    END IF;
  END LOOP;

  EXECUTE pg_catalog.format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', proxy_role);
  EXECUTE pg_catalog.format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', proxy_role);
  EXECUTE pg_catalog.format('REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM %I', proxy_role);
  EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA public FROM %I', proxy_role);
  EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA public TO %I', proxy_role);

  -- Grant SELECT on top-level non-excluded base and partitioned tables (`NOT c.relispartition`).
  -- Child partitions never receive direct grants: reads through a granted partitioned parent
  -- succeed without partition grants, and partitions of excluded parents (such as
  -- `webhook_events_v2_YYYY_MM_DD`) stay inaccessible even when addressed directly.
  FOR rel IN
    SELECT c.oid::regclass AS fqname, c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relispartition
      AND NOT EXISTS (
        SELECT 1 FROM kilo_irp_excluded_tables e
        WHERE e.relname = c.relname
           OR c.relname ~ ('^' || e.relname || '_[0-9]{4}_[0-9]{2}_[0-9]{2}$')
      )
      AND NOT EXISTS (
        SELECT 1 FROM kilo_irp_excluded_columns ec WHERE ec.relname = c.relname
      )
    ORDER BY c.oid
  LOOP
    EXECUTE pg_catalog.format('GRANT SELECT ON TABLE %s TO %I', rel.fqname, proxy_role);
  END LOOP;
  -- Column-level SELECT grants for top-level tables with excluded columns.
  FOR rel IN
    SELECT DISTINCT c.oid, c.oid::regclass AS fqname, c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relispartition
      AND EXISTS (
        SELECT 1 FROM kilo_irp_excluded_columns ec WHERE ec.relname = c.relname
      )
      AND NOT EXISTS (
        SELECT 1 FROM kilo_irp_excluded_tables e WHERE e.relname = c.relname
      )
    ORDER BY c.oid
  LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
    INTO col_list
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = rel.oid
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND NOT EXISTS (
        SELECT 1 FROM kilo_irp_excluded_columns ec
        WHERE ec.relname = rel.relname AND ec.attname = a.attname
      );
    IF col_list IS NOT NULL THEN
      EXECUTE pg_catalog.format('GRANT SELECT (%s) ON TABLE %s TO %I', col_list, rel.fqname, proxy_role);
    END IF;
  END LOOP;

  IF granted_standalone THEN
    EXECUTE pg_catalog.format('REVOKE %I FROM postgres GRANTED BY postgres', owner_role);
  ELSIF granted_inherit THEN
    EXECUTE pg_catalog.format('REVOKE INHERIT OPTION FOR %I FROM postgres GRANTED BY postgres', owner_role);
  END IF;
END
$$;

-- 2. Fail-closed effective ACL verification (including grants inherited from PUBLIC).
DO $$
DECLARE
  proxy_role text := pg_catalog.current_setting('kilo_irp.proxy_role');
  proxy_oid oid := to_regrole(proxy_role)::oid;
  rel record;
  att record;
  fn record;
  sch record;
  priv text;
  direct_temp_grants int;
BEGIN
  -- No CREATE on database and no direct TEMP grant on database for proxy_role.
  IF pg_catalog.has_database_privilege(proxy_role, current_database(), 'CREATE') THEN
    RAISE EXCEPTION '% holds CREATE on database %', proxy_role, current_database();
  END IF;
  SELECT count(*) INTO direct_temp_grants
  FROM pg_catalog.pg_database d
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))
  ) acl
  WHERE d.datname = current_database()
    AND acl.grantee = proxy_oid
    AND acl.privilege_type = 'TEMPORARY';
  IF direct_temp_grants > 0 THEN
    RAISE EXCEPTION '% holds direct TEMP grant on database %', proxy_role, current_database();
  END IF;

  -- Zero USAGE/CREATE on EVERY non-public, non-system schema (exempting Supabase-managed
  -- `pgsodium`'s default PUBLIC USAGE while still refusing CREATE or any direct grant to
  -- proxy_role on `pgsodium`).
  FOR sch IN
    SELECT nspname, nspacl, nspowner
    FROM pg_catalog.pg_namespace
    WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema')
      AND nspname NOT LIKE 'pg_toast%'
      AND nspname NOT LIKE 'pg_temp%'
  LOOP
    IF sch.nspname = 'pgsodium' THEN
      IF pg_catalog.has_schema_privilege(proxy_role, sch.nspname, 'CREATE')
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(coalesce(sch.nspacl, pg_catalog.acldefault('n', sch.nspowner))) acl
          WHERE acl.grantee = proxy_oid
        ) THEN
        RAISE EXCEPTION '% holds CREATE or direct privilege on schema pgsodium', proxy_role;
      END IF;
    ELSIF pg_catalog.has_schema_privilege(proxy_role, sch.nspname, 'USAGE')
      OR pg_catalog.has_schema_privilege(proxy_role, sch.nspname, 'CREATE') THEN
      RAISE EXCEPTION '% holds privilege on non-public schema %', proxy_role, sch.nspname;
    END IF;
  END LOOP;

  IF pg_catalog.has_schema_privilege(proxy_role, 'public', 'CREATE') THEN
    RAISE EXCEPTION '% holds CREATE on schema public', proxy_role;
  END IF;

  -- Every excluded table AND every partition whose partition root is excluded must have ZERO
  -- effective privileges (including via PUBLIC). `pg_partition_root` returns NULL for ordinary
  -- non-partitioned tables, so COALESCE back to `c.oid`.
  FOR rel IN
    SELECT c.oid::regclass AS fqname, c.relname, root.relname AS root_relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_class root ON root.oid = coalesce(pg_catalog.pg_partition_root(c.oid), c.oid)
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND (
        EXISTS (
          SELECT 1 FROM kilo_irp_excluded_tables e
          WHERE e.relname = c.relname
             OR c.relname ~ ('^' || e.relname || '_[0-9]{4}_[0-9]{2}_[0-9]{2}$')
        )
        OR EXISTS (SELECT 1 FROM kilo_irp_excluded_tables e WHERE e.relname = root.relname)
      )
  LOOP
    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(proxy_role, rel.fqname, priv) THEN
        RAISE EXCEPTION '% holds % on excluded relation % (root: %)',
          proxy_role, priv, rel.fqname, rel.root_relname;
      END IF;
    END LOOP;
    IF pg_catalog.has_any_column_privilege(proxy_role, rel.fqname, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION '% holds column privilege on excluded relation % (root: %)',
        proxy_role, rel.fqname, rel.root_relname;
    END IF;
  END LOOP;

  -- Every excluded column (on the parent or any partition of a column-excluded parent) must have
  -- ZERO effective SELECT/INSERT/UPDATE privileges.
  FOR att IN
    SELECT c.oid::regclass AS fqname, c.relname, a.attname
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_class root ON root.oid = coalesce(pg_catalog.pg_partition_root(c.oid), c.oid)
    WHERE n.nspname = 'public'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND (
        EXISTS (
          SELECT 1 FROM kilo_irp_excluded_columns ec
          WHERE ec.relname = c.relname AND ec.attname = a.attname
        )
        OR EXISTS (
          SELECT 1 FROM kilo_irp_excluded_columns ec
          WHERE ec.relname = root.relname AND ec.attname = a.attname
        )
      )
  LOOP
    IF pg_catalog.has_column_privilege(proxy_role, att.fqname, att.attname, 'SELECT')
      OR pg_catalog.has_column_privilege(proxy_role, att.fqname, att.attname, 'INSERT')
      OR pg_catalog.has_column_privilege(proxy_role, att.fqname, att.attname, 'UPDATE')
      OR pg_catalog.has_column_privilege(proxy_role, att.fqname, att.attname, 'REFERENCES') THEN
      RAISE EXCEPTION '% holds privilege on excluded column %.%', proxy_role, att.fqname, att.attname;
    END IF;
  END LOOP;

  -- Zero write privileges on ANY relation in `public`, and zero privileges on views/matviews/
  -- foreign tables/sequences.
  FOR rel IN
    SELECT c.oid::regclass AS fqname, c.relkind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  LOOP
    IF rel.relkind = 'S' THEN
      FOREACH priv IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
        IF pg_catalog.has_sequence_privilege(proxy_role, rel.fqname, priv) THEN
          RAISE EXCEPTION '% holds % on sequence %', proxy_role, priv, rel.fqname;
        END IF;
      END LOOP;
    ELSE
      FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(proxy_role, rel.fqname, priv) THEN
          RAISE EXCEPTION '% holds write privilege % on %', proxy_role, priv, rel.fqname;
        END IF;
      END LOOP;
      IF pg_catalog.has_any_column_privilege(proxy_role, rel.fqname, 'INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '% holds column write/reference privilege on %', proxy_role, rel.fqname;
      END IF;
      IF rel.relkind IN ('v', 'm', 'f')
        AND (
          pg_catalog.has_table_privilege(proxy_role, rel.fqname, 'SELECT')
          OR pg_catalog.has_any_column_privilege(proxy_role, rel.fqname, 'SELECT')
        ) THEN
        RAISE EXCEPTION '% holds SELECT on non-table relation % (relkind=%)',
          proxy_role, rel.fqname, rel.relkind;
      END IF;
    END IF;
  END LOOP;

  -- Zero effective privileges on any relation or sequence in Supabase's `pgsodium` schema (where
  -- PUBLIC holds USAGE). Mirrors the full excluded-relation + sequence privilege check.
  FOR rel IN
    SELECT c.oid::regclass AS fqname, c.relkind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'pgsodium'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  LOOP
    IF rel.relkind = 'S' THEN
      FOREACH priv IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
        IF pg_catalog.has_sequence_privilege(proxy_role, rel.fqname, priv) THEN
          RAISE EXCEPTION '% holds % on pgsodium sequence %', proxy_role, priv, rel.fqname;
        END IF;
      END LOOP;
    ELSE
      FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(proxy_role, rel.fqname, priv) THEN
          RAISE EXCEPTION '% holds % on pgsodium relation %', proxy_role, priv, rel.fqname;
        END IF;
      END LOOP;
      IF pg_catalog.has_any_column_privilege(proxy_role, rel.fqname, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '% holds column privilege on pgsodium relation %', proxy_role, rel.fqname;
      END IF;
    END IF;
  END LOOP;

  -- Zero callable EXECUTE on SECURITY DEFINER routines across all non-system schemas (requiring
  -- both schema USAGE and routine EXECUTE). Only Supabase's 3 read-only `pgsodium` metadata
  -- readers over `valid_key` without `raw_key` are pinned by exact full `regprocedure`
  -- signature; write-capable helpers are not exempt because `default_transaction_read_only`
  -- is USERSET and read-only logins can override it on the primary database. Any other
  -- routine or same-name overload fails closed, and any direct grant is refused.
  FOR fn IN
    SELECT p.oid, p.oid::regprocedure AS sig, n.nspname, p.proacl, p.proowner
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'
      AND p.prosecdef
  LOOP
    IF fn.nspname = 'pgsodium' THEN
      IF EXISTS (
        SELECT 1
        FROM pg_catalog.aclexplode(coalesce(fn.proacl, pg_catalog.acldefault('f', fn.proowner))) acl
        WHERE acl.grantee = proxy_oid
      ) THEN
        RAISE EXCEPTION '% holds direct EXECUTE grant on pgsodium routine %', proxy_role, fn.sig;
      END IF;
      IF pg_catalog.has_schema_privilege(proxy_role, fn.nspname, 'USAGE')
        AND pg_catalog.has_function_privilege(proxy_role, fn.oid, 'EXECUTE')
        AND fn.sig::text NOT IN (
          'pgsodium.get_key_by_id(uuid)',
          'pgsodium.get_key_by_name(text)',
          'pgsodium.get_named_keys(text)'
        ) THEN
        RAISE EXCEPTION '% can execute unpinned pgsodium SECURITY DEFINER routine %',
          proxy_role, fn.sig;
      END IF;
    ELSIF pg_catalog.has_schema_privilege(proxy_role, fn.nspname, 'USAGE')
      AND pg_catalog.has_function_privilege(proxy_role, fn.oid, 'EXECUTE') THEN
      RAISE EXCEPTION '% can execute SECURITY DEFINER routine %', proxy_role, fn.sig;
    END IF;
  END LOOP;
END
$$;

COMMIT;

SELECT rolname, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolconnlimit
FROM pg_catalog.pg_roles
WHERE rolname = :'proxy_role';

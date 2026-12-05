-- Slice 12 cleanup of the UTS SQL surface: the application reads and writes through Drizzle now,
-- so the legacy plpgsql writers and the cross-table guard triggers they needed are removed.
-- Triggers come first, then functions leaf-first. Nothing uses CASCADE, so the migration gate
-- fails on any dependency this list misses.
--
-- The keep set is computed from the live catalog, not from a hand list: every routine reachable
-- from a surviving trigger body, from a CHECK/default/view, or from the documented allowlist
-- stays. plpgsql bodies resolve calls at run time and PostgreSQL records no dependency for them,
-- so the reachability walk reads `pg_proc.prosrc` as well as `pg_depend`.
--
-- Retained on purpose:
--   * the ten ACL routines the application still calls or the DDL pins: lookup_pat,
--     lookup_bot_key, end_long_transactions, exempt_code_attestation, maintain_audit_partitions,
--     is_audit_event, is_scope, is_scope_set, anonymous_writer and
--     is_current_web_invalidation_receipt, plus their helpers;
--   * the operator and tooling routines audit_partition_maintenance_at,
--     audit_partition_unrelayed_query, end_long_transactions_after,
--     advance_runtime_delegation_pepper, account_of_email and require_inputs;
--   * the row-local single-invariant triggers and the structural CHECK/generated-column functions,
--     including the row-local clauses of three mixed guards rewritten below;
--   * the import, mirror and readiness routines held for slice 12B, and every helper they call;
--   * uts.exchange_ci_token, whose removal is deferred to a separate SQL cleanup migration.
--
-- Rollback is one-way: this removes the old Worker's SQL fallback. Apply it only after the
-- Drizzle writers have held full rollout with no fallback traffic.
--
-- 55 triggers, 250 functions.
--
-- Three mixed guards lose their cross-table lookups but keep their row-local clauses. Replacing
-- the bodies here keeps the surviving triggers attached to the narrowed checks.
CREATE OR REPLACE FUNCTION uts.guard_browser_selected_sso_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF num_nonnulls(OLD.sso_connection_id, OLD.sso_organization_id, OLD.selected_sso_activation) <> 0 THEN
    RAISE EXCEPTION 'WorkOS session provenance is immutable once set'
      USING ERRCODE = '23514', CONSTRAINT = 'browser_selected_sso_proof';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_attestation_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.claimed_at = now() - interval '15 seconds'
    AND OLD.state = 'verifying' AND NEW.claim_id <> OLD.claim_id
    AND (NEW.state, NEW.attestation_type, NEW.key_id, NEW.settled_at)
      IS NOT DISTINCT FROM (OLD.state, OLD.attestation_type, OLD.key_id, OLD.settled_at)
  THEN
    RETURN NEW;
  END IF;
  IF NEW.state = 'verifying' THEN
    IF NEW.claimed_at IS DISTINCT FROM now()
      OR (TG_OP = 'UPDATE' AND (OLD.claim_id = NEW.claim_id OR OLD.claimed_at > now() - interval '15 seconds'))
    THEN
      RAISE EXCEPTION 'attestation requires a claim on a live first-party code'
        USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
    END IF;
  ELSIF TG_OP <> 'UPDATE'
    OR (NEW.claim_id, NEW.claimed_at, NEW.attestation_type, NEW.key_id)
      IS DISTINCT FROM (OLD.claim_id, OLD.claimed_at, OLD.attestation_type, OLD.key_id)
    OR NEW.settled_at IS DISTINCT FROM now()
  THEN
    RAISE EXCEPTION 'attestation settlement must preserve its claim and proof'
      USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_notice_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.delivery IN ('delivered', 'failed')
    OR NEW.rounds <> OLD.rounds + (NEW.delivery = 'sending')::integer
    OR (NEW.delivery IN ('pending', 'sending') AND (
      NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
      OR NEW.old_email IS DISTINCT FROM OLD.old_email
    ))
    OR (NEW.delivery = 'sending' AND NOT (
      NEW.claimed_at = now()
      AND NEW.claim_id IS DISTINCT FROM OLD.claim_id
      AND (
        (OLD.delivery = 'pending' AND OLD.next_attempt_at <= now()
          AND OLD.created_at >= now() - interval '24 hours')
        OR (OLD.delivery = 'sending' AND OLD.claimed_at < now() - interval '5 minutes')
      )
    ))
    OR (NEW.delivery = 'pending' AND (
      OLD.delivery <> 'sending'
      OR NEW.next_attempt_at IS DISTINCT FROM
        now() + (CASE OLD.rounds WHEN 1 THEN interval '1 minute' ELSE interval '5 minutes' END)
    ))
    OR (NEW.delivery IN ('delivered', 'failed') AND (
      (OLD.delivery <> 'sending' AND NOT (
        OLD.delivery = 'pending' AND OLD.next_attempt_at <= now()
          AND OLD.created_at < now() - interval '24 hours'
      ))
      OR coalesce(NEW.delivered_at, NEW.failed_at) IS DISTINCT FROM now()
    ))
  THEN
    RAISE EXCEPTION 'invalid notice transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER accounts_guard_access_block_cutoff ON uts.accounts;
--> statement-breakpoint
DROP TRIGGER accounts_guard_erasure_evidence ON uts.accounts;
--> statement-breakpoint
DROP TRIGGER authority_hold_effects_guard_order ON uts.authority_hold_effects;
--> statement-breakpoint
DROP TRIGGER authority_hold_effects_guard_revoke_result ON uts.authority_hold_effects;
--> statement-breakpoint
DROP TRIGGER authority_hold_effects_guard_settlement ON uts.authority_hold_effects;
--> statement-breakpoint
DROP TRIGGER authority_holds_guard_prepare ON uts.authority_holds;
--> statement-breakpoint
DROP TRIGGER authority_holds_guard_resolve ON uts.authority_holds;
--> statement-breakpoint
DROP TRIGGER authority_holds_guard_saved_status ON uts.authority_holds;
--> statement-breakpoint
DROP TRIGGER browser_sessions_record_sign_in ON uts.browser_sessions;
--> statement-breakpoint
DROP TRIGGER attestation_claim ON uts.code_attestations;
--> statement-breakpoint
DROP TRIGGER attestation_key_use ON uts.code_attestations;
--> statement-breakpoint
DROP TRIGGER code_attestations_guard_refusal_audit ON uts.code_attestations;
--> statement-breakpoint
DROP TRIGGER code_attestations_guard_retention ON uts.code_attestations;
--> statement-breakpoint
DROP TRIGGER device_approval_audit ON uts.device_codes;
--> statement-breakpoint
DROP TRIGGER device_approval_proof ON uts.device_codes;
--> statement-breakpoint
DROP TRIGGER method_add_gate_audit ON uts.gate_passes;
--> statement-breakpoint
DROP TRIGGER method_add_gate_proof ON uts.gate_passes;
--> statement-breakpoint
DROP TRIGGER passkey_gate_audit ON uts.gate_passes;
--> statement-breakpoint
DROP TRIGGER passkey_gate_proof ON uts.gate_passes;
--> statement-breakpoint
DROP TRIGGER known_devices_guard_source ON uts.known_devices;
--> statement-breakpoint
DROP TRIGGER known_networks_guard_source ON uts.known_networks;
--> statement-breakpoint
DROP TRIGGER notice_attempts_guard_claim ON uts.notice_attempts;
--> statement-breakpoint
DROP TRIGGER notice_attempts_guard_completion ON uts.notice_attempts;
--> statement-breakpoint
DROP TRIGGER notices_guard_finish ON uts.notices;
--> statement-breakpoint
DROP TRIGGER notices_guard_source ON uts.notices;
--> statement-breakpoint
DROP TRIGGER bot_key_keep_authority ON uts.org_bot_keys;
--> statement-breakpoint
DROP TRIGGER bot_key_org_credential_creator ON uts.org_bot_keys;
--> statement-breakpoint
DROP TRIGGER org_memberships_guard_removal_result ON uts.org_memberships;
--> statement-breakpoint
DROP TRIGGER passkey_registration_audit ON uts.passkey_credentials;
--> statement-breakpoint
DROP TRIGGER passkey_registration_cap ON uts.passkey_credentials;
--> statement-breakpoint
DROP TRIGGER passkey_registration_proofs ON uts.passkey_credentials;
--> statement-breakpoint
DROP TRIGGER pat_org_credential_creator ON uts.personal_access_tokens;
--> statement-breakpoint
DROP TRIGGER pats_require_revocation_feed ON uts.personal_access_tokens;
--> statement-breakpoint
DROP TRIGGER preview_session_audit ON uts.preview_sessions;
--> statement-breakpoint
DROP TRIGGER preview_session_ticket_and_deadline ON uts.preview_sessions;
--> statement-breakpoint
DROP TRIGGER refresh_grants_record_sign_in ON uts.refresh_grants;
--> statement-breakpoint
DROP TRIGGER refresh_grants_require_revocation_feed ON uts.refresh_grants;
--> statement-breakpoint
DROP TRIGGER revocations_guard_unblock ON uts.revocations;
--> statement-breakpoint
DROP TRIGGER runtime_handle_audit ON uts.runtime_handles;
--> statement-breakpoint
DROP TRIGGER runtime_handle_authority ON uts.runtime_handles;
--> statement-breakpoint
DROP TRIGGER sandbox_end_audited ON uts.sandbox_grants;
--> statement-breakpoint
DROP TRIGGER sign_ins_guard_new_notice ON uts.sign_ins;
--> statement-breakpoint
DROP TRIGGER sign_ins_guard_source ON uts.sign_ins;
--> statement-breakpoint
DROP TRIGGER step_up_audit ON uts.step_ups;
--> statement-breakpoint
DROP TRIGGER step_up_challenge ON uts.step_ups;
--> statement-breakpoint
DROP TRIGGER step_up_counter ON uts.step_ups;
--> statement-breakpoint
DROP TRIGGER subject_tombstones_guard_evidence ON uts.subject_tombstones;
--> statement-breakpoint
DROP TRIGGER third_party_consent_authority ON uts.third_party_consents;
--> statement-breakpoint
DROP TRIGGER third_party_consent_effects ON uts.third_party_consents;
--> statement-breakpoint
DROP TRIGGER third_party_families_require_revocation_feed ON uts.third_party_grant_families;
--> statement-breakpoint
DROP TRIGGER sidebar_grant_admission ON uts.workspace_sidebar_grants;
--> statement-breakpoint
DROP TRIGGER sidebar_grant_registration_audit ON uts.workspace_sidebar_grants;
--> statement-breakpoint
DROP TRIGGER sidebar_grant_renewal_audit ON uts.workspace_sidebar_grants;
--> statement-breakpoint
DROP TRIGGER worktree_grant_admission_audit ON uts.worktree_runtime_grants;
--> statement-breakpoint
DROP TRIGGER worktree_grant_deadline ON uts.worktree_runtime_grants;
--> statement-breakpoint
DROP FUNCTION uts.accept_client_assertion(bytea,text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.account_session(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.ack_app_account_events(uuid[]);
--> statement-breakpoint
DROP FUNCTION uts.add_sign_in_method(text,text,uts.sign_in_provider,text,text,uuid,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.advance_audit_watermark(smallint,bigint,xid8,bigint,bigint);
--> statement-breakpoint
DROP FUNCTION uts.assert_unheld_authority_domain(text);
--> statement-breakpoint
DROP FUNCTION uts.audit_account_gate_refusal(text,text,uuid,uuid,text,uts.gated_action);
--> statement-breakpoint
DROP FUNCTION uts.audit_account_refusal(text,text,text,integer,integer,jsonb,text);
--> statement-breakpoint
DROP FUNCTION uts.audit_gate_refusal(text,text,uuid,uts.gated_action,text);
--> statement-breakpoint
DROP FUNCTION uts.audit_session_gate_refusal(text,text,uuid,uts.gated_action,text);
--> statement-breakpoint
DROP FUNCTION uts.automation_runtime_source_active(text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.bot_runtime_source(text,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.bridge_legacy_session(text,text,timestamp with time zone,text,text,bytea,text,timestamp with time zone,bytea,text,timestamp with time zone,bytea,text[]);
--> statement-breakpoint
DROP FUNCTION uts.browser_token_lifetimes(text[],timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.check_attestation_key_use();
--> statement-breakpoint
DROP FUNCTION uts.check_bot_key_keep_authority();
--> statement-breakpoint
DROP FUNCTION uts.check_device_approval_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_device_approval_proof();
--> statement-breakpoint
DROP FUNCTION uts.check_method_add_gate_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_passkey_gate_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_passkey_gate_proof();
--> statement-breakpoint
DROP FUNCTION uts.check_passkey_registration_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_passkey_registration_cap();
--> statement-breakpoint
DROP FUNCTION uts.check_passkey_registration_proofs();
--> statement-breakpoint
DROP FUNCTION uts.check_preview_session_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_runtime_handle_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_sandbox_end_audited();
--> statement-breakpoint
DROP FUNCTION uts.check_step_up_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_step_up_challenge();
--> statement-breakpoint
DROP FUNCTION uts.check_step_up_counter();
--> statement-breakpoint
DROP FUNCTION uts.check_third_party_consent_effects();
--> statement-breakpoint
DROP FUNCTION uts.check_workspace_grant_admission_audit();
--> statement-breakpoint
DROP FUNCTION uts.check_worktree_browser_source(text,uuid,uuid,timestamp with time zone,text);
--> statement-breakpoint
DROP FUNCTION uts.claim_account_denied_audit(text);
--> statement-breakpoint
DROP FUNCTION uts.claim_code_attestation(bytea,text,text,text,bytea,uuid,uts.attestation_type,bytea);
--> statement-breakpoint
DROP FUNCTION uts.claim_credential_notice(text,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.claim_denied_audit(uts.client_kind,uuid);
--> statement-breakpoint
DROP FUNCTION uts.claim_due_notices(integer);
--> statement-breakpoint
DROP FUNCTION uts.claim_notice(uuid);
--> statement-breakpoint
DROP FUNCTION uts.claim_notice_rows(uuid[]);
--> statement-breakpoint
DROP FUNCTION uts.claim_session_denied_audit(uuid);
--> statement-breakpoint
DROP FUNCTION uts.client_network(inet);
--> statement-breakpoint
DROP FUNCTION uts.complete_email_link(text,bytea,bytea,boolean,bytea,text,inet,integer,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.complete_passkey_sign_in(text,bytea,uuid,bigint,bigint,boolean,bytea,text,inet,integer,text,text);
--> statement-breakpoint
DROP FUNCTION uts.complete_passkey_step_up(text,bytea,bytea,uuid,bigint,bigint,boolean);
--> statement-breakpoint
DROP FUNCTION uts.complete_provider_sign_in(text,bytea,bytea,uts.sign_in_provider,text,text,boolean,text,bytea,text,inet,integer,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.complete_provider_sign_in(text,bytea,bytea,uts.sign_in_provider,text,text,boolean,text,text,bytea,text,inet,integer,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.count_email_code_failure(text,bytea);
--> statement-breakpoint
DROP FUNCTION uts.count_user_code_failure(text,inet);
--> statement-breakpoint
DROP FUNCTION uts.create_bot_key(text,text,uuid,uuid,text,bytea,text,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.create_device_code(bytea,bytea,text,text[],text,inet,integer,text,text);
--> statement-breakpoint
DROP FUNCTION uts.create_pat(text,text,uuid,text,bytea,text,text,uuid,integer);
--> statement-breakpoint
DROP FUNCTION uts.create_runtime_delegation(text,text,text,uuid,uuid,text,timestamp with time zone,uuid,text,text,text,integer,uuid,timestamp with time zone,integer,bytea,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.create_webauthn_challenge(uts.webauthn_ceremony,bytea,text,bytea,bytea);
--> statement-breakpoint
DROP FUNCTION uts.create_work_source(text,bytea,bytea,text,timestamp with time zone,text,text,text[],uuid,text,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.create_workflow_grant(text,bytea,bytea,text,timestamp with time zone,text,text,text[],uuid);
--> statement-breakpoint
DROP FUNCTION uts.decide_device_code(text,bytea,bytea,inet,boolean,boolean);
--> statement-breakpoint
DROP FUNCTION uts.decide_device_code_rows(text,bytea,bytea,inet,boolean,boolean);
--> statement-breakpoint
DROP FUNCTION uts.delegated_scopes(text);
--> statement-breakpoint
DROP FUNCTION uts.derive_work_source(text,uuid,text,text,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.end_all_web_sessions(text,bytea,bytea,text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.end_issuer_browser_session(text,bytea);
--> statement-breakpoint
DROP FUNCTION uts.end_sandbox_grant(text,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.end_session_ingest_runtime_parent(uuid);
--> statement-breakpoint
DROP FUNCTION uts.end_web_session(text,bytea,bytea,text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.ensure_ci_bot_account(uuid);
--> statement-breakpoint
DROP FUNCTION uts.ensure_internal_bot_account(text,text);
--> statement-breakpoint
DROP FUNCTION uts.exchange_authorization_code(text,bytea,text,text,text,bytea,text,uuid,bytea,uts.client_class,text,text,inet,integer,text,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.exchange_authorization_code_before_extension_org(text,bytea,text,text,text,bytea,text,uuid,bytea,uts.client_class,text,text,inet,integer,text,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.exchange_authorization_code_before_mcp_selected_sso(text,bytea,text,text,text,bytea,text,uuid,bytea,uts.client_class,text,text,inet,integer,text,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.exchange_authorization_code_before_selected_sso(text,bytea,text,text,text,bytea,text,uuid,bytea,uts.client_class,text,text,inet,integer,text,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.exchange_delegated_token(text,uts.client_kind,text,text,uuid,uuid,text,timestamp with time zone,uuid,text,text,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.exchange_delegated_token_before_extension_org(text,uts.client_kind,text,text,uuid,uuid,text,timestamp with time zone,uuid,text,text,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.exchange_delegated_token_before_selected_sso(text,uts.client_kind,text,text,uuid,uuid,text,timestamp with time zone,uuid,text,text,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.exchange_device_code(text,bytea,text,uts.client_class,bytea,text,uuid,bytea,text,text,inet,integer,text,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.exchange_home_widget_grant(text,bytea,uuid,text,bytea,text,uuid,bytea,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.exchange_home_widget_grant_before_selected_sso(text,bytea,uuid,text,bytea,text,uuid,bytea,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.exchange_web_code(text,bytea,text,text,text,bytea,text,timestamp with time zone,bytea,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.exchange_web_recovery_code(text,bytea,text,text,text,bytea,text,timestamp with time zone,bytea,text[],text[],text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.exchange_work_source(text,uuid,text,text,text,text,text,text,text,text,boolean);
--> statement-breakpoint
DROP FUNCTION uts.extend_third_party_client(text,integer);
--> statement-breakpoint
DROP FUNCTION uts.find_selected_org_mcp_consent(uuid,text,text,uuid,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.find_work_source_root(text,uuid,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.finish_email_sign_in(text,text,uts.auth_method,bytea,text,inet,integer,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.finish_notice(uuid,uuid,uts.notice_channel[],jsonb);
--> statement-breakpoint
DROP FUNCTION uts.grant_third_party_consent(text,bytea,text,uuid,text[]);
--> statement-breakpoint
DROP FUNCTION uts.guard_access_block_cutoff();
--> statement-breakpoint
DROP FUNCTION uts.guard_account_erasure_evidence();
--> statement-breakpoint
DROP FUNCTION uts.guard_attestation_refusal_audit();
--> statement-breakpoint
DROP FUNCTION uts.guard_attestation_retention();
--> statement-breakpoint
DROP FUNCTION uts.guard_hold_effect_order();
--> statement-breakpoint
DROP FUNCTION uts.guard_hold_lifecycle_evidence();
--> statement-breakpoint
DROP FUNCTION uts.guard_hold_revoke_result();
--> statement-breakpoint
DROP FUNCTION uts.guard_hold_saved_status();
--> statement-breakpoint
DROP FUNCTION uts.guard_hold_settlement_evidence();
--> statement-breakpoint
DROP FUNCTION uts.guard_known_sign_in_source();
--> statement-breakpoint
DROP FUNCTION uts.guard_membership_removal_result();
--> statement-breakpoint
DROP FUNCTION uts.guard_new_sign_in_notice();
--> statement-breakpoint
DROP FUNCTION uts.guard_notice_attempt_claim();
--> statement-breakpoint
DROP FUNCTION uts.guard_notice_attempt_completion();
--> statement-breakpoint
DROP FUNCTION uts.guard_notice_finish();
--> statement-breakpoint
DROP FUNCTION uts.guard_org_credential_creator();
--> statement-breakpoint
DROP FUNCTION uts.guard_preview_session_ticket_and_deadline();
--> statement-breakpoint
DROP FUNCTION uts.guard_runtime_handle_authority();
--> statement-breakpoint
DROP FUNCTION uts.guard_security_notice_source();
--> statement-breakpoint
DROP FUNCTION uts.guard_sidebar_grant_admission();
--> statement-breakpoint
DROP FUNCTION uts.guard_sign_in_history_source();
--> statement-breakpoint
DROP FUNCTION uts.guard_subject_tombstone_evidence();
--> statement-breakpoint
DROP FUNCTION uts.guard_third_party_consent_authority();
--> statement-breakpoint
DROP FUNCTION uts.guard_unblock_feed_evidence();
--> statement-breakpoint
DROP FUNCTION uts.guard_worktree_grant_deadline();
--> statement-breakpoint
DROP FUNCTION uts.import_account(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.import_account_attested(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint,boolean,text[],text);
--> statement-breakpoint
DROP FUNCTION uts.import_account_before_mailbox_confirmation(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.import_account_guarded(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.import_account_rows(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.import_account_unheld(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.import_bound_guided_account(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint,boolean,text[],text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.import_bulk_account(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint,text[]);
--> statement-breakpoint
DROP FUNCTION uts.import_portable_account_attested(text,text,text,text,uts.account_status,jsonb,jsonb,jsonb,text,bigint,text[]);
--> statement-breakpoint
DROP FUNCTION uts.import_sso_authority_matches(text,jsonb,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.inspect_preview_entry(bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.introspect_refresh_token(bytea,text,bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.introspect_refresh_token_before_selected_sso(bytea,text,bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.is_personal_runtime_control_scope(text);
--> statement-breakpoint
DROP FUNCTION uts.issue_authorization_code(text,bytea,text,uts.client_kind,text,uuid,text,text[],text[],uuid,text,bytea,timestamp with time zone,text[],uuid);
--> statement-breakpoint
DROP FUNCTION uts.issue_authorization_code_before_extension_org(text,bytea,text,uts.client_kind,text,uuid,text,text[],text[],uuid,text,bytea,timestamp with time zone,text[],uuid);
--> statement-breakpoint
DROP FUNCTION uts.issue_authorization_code_before_mcp_selected_sso(text,bytea,text,uts.client_kind,text,uuid,text,text[],text[],uuid,text,bytea,timestamp with time zone,text[],uuid);
--> statement-breakpoint
DROP FUNCTION uts.issue_authorization_code_before_selected_sso(text,bytea,text,uts.client_kind,text,uuid,text,text[],text[],uuid,text,bytea,timestamp with time zone,text[],uuid);
--> statement-breakpoint
DROP FUNCTION uts.issue_discord_stream_ticket(text,uuid,bytea,uuid);
--> statement-breakpoint
DROP FUNCTION uts.issue_grant_scope_ticket(text,bytea,uuid,text,bytea,text,bytea,uts.ticket_purpose,text,text,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.issue_preview_session(text,bytea,bytea,text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.issue_runtime_handle(text,bytea,bytea,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.issue_sandbox_grant(text,uuid,text,text,text,text[],integer,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.issue_ticket(text,bytea,uuid,text,bytea,text,bytea,uts.ticket_purpose,text,text);
--> statement-breakpoint
DROP FUNCTION uts.issue_ticket_before_selected_sso(text,bytea,uuid,text,bytea,text,bytea,uts.ticket_purpose,text,text);
--> statement-breakpoint
DROP FUNCTION uts.issue_web_session_ticket(text,bytea,bytea,text,timestamp with time zone,bytea,uts.ticket_purpose,text,text,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.keep_bot_key(text,text,uuid,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.list_bot_keys(text,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.list_pats(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.list_third_party_consents(bytea);
--> statement-breakpoint
DROP FUNCTION uts.live_browser_session(bytea);
--> statement-breakpoint
DROP FUNCTION uts.live_discord_stream_run(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.live_feed_entries(uts.revocation_kind,text);
--> statement-breakpoint
DROP FUNCTION uts.live_feed_entries(uts.revocation_kind,text[]);
--> statement-breakpoint
DROP FUNCTION uts.live_feed_entries_of_refresh_token(bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.live_mobile_grants(text[],uuid[]);
--> statement-breakpoint
DROP FUNCTION uts.live_web_session(bytea);
--> statement-breakpoint
DROP FUNCTION uts.lock_org_role(uuid,text,uts.auth_method[],uts.org_role[]);
--> statement-breakpoint
DROP FUNCTION uts.maintain_attestation_rows();
--> statement-breakpoint
DROP FUNCTION uts.maintain_bot_runtime_delegations();
--> statement-breakpoint
DROP FUNCTION uts.maintain_guided_attempts();
--> statement-breakpoint
DROP FUNCTION uts.maintain_notice_rows(integer);
--> statement-breakpoint
DROP FUNCTION uts.maintain_oauth_rows();
--> statement-breakpoint
DROP FUNCTION uts.maintain_ordinary_subject_operation_rows();
--> statement-breakpoint
DROP FUNCTION uts.maintain_provider_sign_in_rows();
--> statement-breakpoint
DROP FUNCTION uts.maintain_runtime_delegations();
--> statement-breakpoint
DROP FUNCTION uts.maintain_sign_in_rows();
--> statement-breakpoint
DROP FUNCTION uts.maintain_subject_operation_rows();
--> statement-breakpoint
DROP FUNCTION uts.maintain_third_party_client_rows();
--> statement-breakpoint
DROP FUNCTION uts.mint_bot_token(text,text,text,uuid,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.mint_sandbox_token(uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.mint_session_ingest_runtime_token(text,text,uuid,text,uuid,integer);
--> statement-breakpoint
DROP FUNCTION uts.mint_unbound_workflow_token(text,text,uuid,text,text[],integer);
--> statement-breakpoint
DROP FUNCTION uts.mint_web_session_token(text,bytea,bytea,text,timestamp with time zone,text,boolean,uuid,uts.org_role);
--> statement-breakpoint
DROP FUNCTION uts.mint_workflow_token(text,text,uuid,text,text[],integer);
--> statement-breakpoint
DROP FUNCTION uts.network_key(inet,integer);
--> statement-breakpoint
DROP FUNCTION uts.open_browser_session(text,text,bytea,uts.auth_method,jsonb,text,inet,integer,text,text);
--> statement-breakpoint
DROP FUNCTION uts.open_browser_tier_a_gate_pass(text,bytea,uts.gated_action,bytea,bytea,bytea,bytea);
--> statement-breakpoint
DROP FUNCTION uts.open_tier_a_gate_pass(text,text,uuid,uts.gated_action,bytea,bytea,bytea,bytea);
--> statement-breakpoint
DROP FUNCTION uts.org_role_met(uuid,text,uts.auth_method[],uts.org_role[]);
--> statement-breakpoint
DROP FUNCTION uts.preview_session_parent_deadline(uts.tickets);
--> statement-breakpoint
DROP FUNCTION uts.read_app_account_events(integer);
--> statement-breakpoint
DROP FUNCTION uts.read_automation_runtime_delegation(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.read_bot_runtime_delegation(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.read_browser_session(bytea);
--> statement-breakpoint
DROP FUNCTION uts.read_device_code(bytea,bytea,inet);
--> statement-breakpoint
DROP FUNCTION uts.read_discord_stream_link(text,uuid,bytea,uuid);
--> statement-breakpoint
DROP FUNCTION uts.read_passkey_assertion(uts.webauthn_ceremony,bytea,bytea,bytea);
--> statement-breakpoint
DROP FUNCTION uts.read_refresh_grant(bytea);
--> statement-breakpoint
DROP FUNCTION uts.read_rotated_third_party_token(bytea);
--> statement-breakpoint
DROP FUNCTION uts.read_selected_org_browser_session(bytea,uuid);
--> statement-breakpoint
DROP FUNCTION uts.read_third_party_refresh_token(bytea);
--> statement-breakpoint
DROP FUNCTION uts.read_web_session(bytea,bytea,text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.read_workspace_runtime_link(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.record_browser_sign_in();
--> statement-breakpoint
DROP FUNCTION uts.record_device_sign_in();
--> statement-breakpoint
DROP FUNCTION uts.record_passkey_failure(text,uuid,uts.webauthn_ceremony,text);
--> statement-breakpoint
DROP FUNCTION uts.record_sign_in(text,uts.sign_in_session_kind,uuid,bytea,text,uts.auth_method[],text,text,inet,integer,text,text);
--> statement-breakpoint
DROP FUNCTION uts.redeem_discord_stream_ticket(text,bytea,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.redeem_ticket(text,bytea,text,uts.ticket_purpose,text);
--> statement-breakpoint
DROP FUNCTION uts.refresh_first_party(text,bytea,uuid,text,bytea,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.refresh_first_party_before_extension_org(text,bytea,uuid,text,bytea,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.refresh_first_party_before_selected_sso(text,bytea,uuid,text,bytea,text,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.refresh_third_party(text,bytea,text,bytea,text[],text[],boolean);
--> statement-breakpoint
DROP FUNCTION uts.refresh_third_party_before_selected_sso(text,bytea,text,bytea,text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.register_automation_runtime_delegation(text,uuid,jsonb,timestamp with time zone,text,timestamp with time zone,integer,bytea);
--> statement-breakpoint
DROP FUNCTION uts.register_bot_runtime_delegation(text,uuid,uuid,text,text,uuid,text,timestamp with time zone,text,timestamp with time zone,integer,bytea);
--> statement-breakpoint
DROP FUNCTION uts.register_discord_stream_run(text,uuid,text,text,uuid,text,uuid,uuid,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.register_passkey(text,bytea,bytea,bytea,bytea,bigint,uuid,text[],boolean,boolean,text);
--> statement-breakpoint
DROP FUNCTION uts.register_session_ingest_runtime_parent(text,uuid,text,text,uuid,text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.renew_automation_runtime_delegation(text,uuid,integer,bytea,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.renew_bot_runtime_delegation(text,uuid,integer,bytea,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.renew_runtime_delegation(text,text,uuid,integer,bytea,timestamp with time zone,integer);
--> statement-breakpoint
DROP FUNCTION uts.renew_runtime_delegation_before_extension_org(text,text,uuid,integer,bytea,timestamp with time zone,integer);
--> statement-breakpoint
DROP FUNCTION uts.require_grant_revocation_feed();
--> statement-breakpoint
DROP FUNCTION uts.revoke_bitbucket_code_review_grant(text,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_bitbucket_workspace_access_token_grant(text,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_bot_key(text,text,uuid,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_bot_runtime_delegation(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_git_forge_grant(text,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.revoke_pat(text,text,uuid,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_refresh_token(text,bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.revoke_runtime_delegation(text,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_web_device(text,bytea,bytea,text,timestamp with time zone,uuid);
--> statement-breakpoint
DROP FUNCTION uts.revoke_work_source(text,text,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.role_allows_scopes(text[],uts.org_role);
--> statement-breakpoint
DROP FUNCTION uts.rotated_token_key(bytea);
--> statement-breakpoint
DROP FUNCTION uts.sandbox_scope_allowed(text,uts.org_role);
--> statement-breakpoint
DROP FUNCTION uts.save_third_party_client(text,text,text[],jsonb,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.scope_org_roles(text);
--> statement-breakpoint
DROP FUNCTION uts.scopes_need_step_up(text[]);
--> statement-breakpoint
DROP FUNCTION uts.select_token_scopes(text[],text[],text[]);
--> statement-breakpoint
DROP FUNCTION uts.selected_org_mcp_grant_is_current(text,uuid,text,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.selected_org_mobile_grant_is_current(text,uuid,text,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.selected_org_sso_from_browser(uuid,text,uuid,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.selected_org_sso_is_current(text,uuid,text,text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.settle_code_attestation(text,bytea,uuid,text,bytea,bigint,text);
--> statement-breakpoint
DROP FUNCTION uts.settle_legacy_new_method(text,uts.sign_in_provider,text,text,boolean,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.settle_new_method(text,uts.sign_in_provider,text,text,boolean,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.settle_new_method_before_mailbox_confirmation(text,uts.sign_in_provider,text,text,boolean,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.settle_new_method_without_removal_fence(text,uts.sign_in_provider,text,text,boolean,uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.sign_in_with_method(text,uts.sign_in_provider,text,text,boolean,uuid,uts.auth_method,bytea,text,inet,integer,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.sso_app_organization(text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.start_email_sign_in(text,bytea,bytea,bytea,bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.start_sign_in_flow(text,bytea,uts.sign_in_provider,bytea,uts.sign_in_intent,bytea,uuid,text,text);
--> statement-breakpoint
DROP FUNCTION uts.subject_revoked_since(text,timestamp with time zone);
--> statement-breakpoint
DROP FUNCTION uts.token_lifetimes(text[]);
--> statement-breakpoint
DROP FUNCTION uts.use_passkey(uuid,text,bigint,bigint,boolean);
--> statement-breakpoint
DROP FUNCTION uts.use_tier_a_code(text,uts.email_code_address,bytea,bytea,boolean);
--> statement-breakpoint
DROP FUNCTION uts.user_code_entries_left(text,inet);
--> statement-breakpoint
DROP FUNCTION uts.verify_email_code(text,bytea,bytea,bytea,text,inet,integer,text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.verify_preview_session(bytea,text);
--> statement-breakpoint
DROP FUNCTION uts.verify_runtime_handle(bytea,boolean);
--> statement-breakpoint
DROP FUNCTION uts.withdraw_third_party_consent(text,bytea,uuid);
--> statement-breakpoint
DROP FUNCTION uts.workspace_sidebar_grant(text,text,jsonb,uuid,timestamp with time zone,text);
--> statement-breakpoint
DROP FUNCTION uts.worktree_runtime_grant(text,text,jsonb,jsonb,uuid,timestamp with time zone,text);
--> statement-breakpoint
DROP FUNCTION uts.write_gated_bot_key(text,uuid,uuid,uuid,text,bytea,text,text,integer);
--> statement-breakpoint
DROP FUNCTION uts.write_gated_pat(text,uuid,uuid,text,bytea,text,text,uuid,integer);
--> statement-breakpoint
DROP FUNCTION uts.org_requirement_met(uuid,uts.membership_status,uts.sso_enforcement,uts.auth_method[]);

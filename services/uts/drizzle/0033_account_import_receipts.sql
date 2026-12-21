CREATE TABLE "uts"."account_import_receipts" (
	"account_id" text NOT NULL,
	"provider" "uts"."sign_in_provider" NOT NULL,
	"provider_subject" text NOT NULL,
	"xid" "xid8" NOT NULL,
	CONSTRAINT "account_import_receipts_account_id_provider_provider_subject_pk" PRIMARY KEY("account_id","provider","provider_subject")
);
--> statement-breakpoint
ALTER TABLE "uts"."account_import_receipts" ADD CONSTRAINT "account_import_receipts_method_fkey" FOREIGN KEY ("provider","provider_subject") REFERENCES "uts"."sign_in_methods"("provider","provider_subject") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_normalized_primary_email_key" ON "uts"."accounts" USING btree (lower(btrim("primary_email"))) WHERE "uts"."accounts"."status" IN ('active', 'blocked');
--> statement-breakpoint
GRANT USAGE ON SCHEMA uts TO uts_import;
--> statement-breakpoint
REVOKE INSERT (legacy_credential_ref) ON uts.sign_in_methods FROM uts_app;
--> statement-breakpoint
REVOKE INSERT (imported_at) ON uts.passkey_credentials FROM uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (xid) ON uts.account_import_receipts TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, primary_email, status, blocked_at, status_version, email_version, imported_at,
  credential_import_version, credential_recovery_required),
  INSERT (id, primary_email, status, blocked_at, status_version, email_version, imported_at,
  revoked_before, credential_import_version), UPDATE (id, primary_email, status, blocked_at,
  status_version, email_version, updated_at, revoked_before, credential_recovery_required),
  DELETE ON uts.accounts TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, provider, provider_subject, verified_email, sso_connection_id,
  legacy_credential_ref), INSERT (account_id, provider, provider_subject, verified_email,
  sso_connection_id, added_at, legacy_credential_ref), DELETE ON uts.sign_in_methods TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, credential_id, public_key, sign_count, rp_id, user_handle, imported_at),
  INSERT (account_id, credential_id, public_key, sign_count, aaguid, transports, backup_eligible,
  backed_up, rp_id, name, added_at, user_handle, imported_at), UPDATE (sign_count),
  DELETE ON uts.passkey_credentials TO uts_import;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_passkey_counter_use() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user = 'uts_import' AND OLD.imported_at IS NOT NULL
    AND NEW.last_challenge_hash IS NOT DISTINCT FROM OLD.last_challenge_hash
    AND NEW.sign_count >= OLD.sign_count
  THEN
    RETURN NEW;
  END IF;
  IF NEW.last_challenge_hash IS NULL OR NEW.last_challenge_hash IS NOT DISTINCT FROM OLD.last_challenge_hash
    OR (NEW.sign_count <= OLD.sign_count AND (NEW.sign_count <> 0 OR OLD.sign_count <> 0))
  THEN
    RAISE EXCEPTION 'a passkey use requires a new challenge and a valid counter'
      USING ERRCODE = '23514', CONSTRAINT = 'passkey_counter_use';
  END IF;
  NEW.last_used_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
GRANT SELECT (id, org_id, workos_connection_id, workos_organization_id, status)
  ON uts.sso_connections TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, org_id, domain, status) ON uts.sso_domains TO uts_import;
--> statement-breakpoint
GRANT SELECT (org_id, enforcement) ON uts.org_sso_policies TO uts_import;
--> statement-breakpoint
GRANT SELECT (org_id, account_id, role, status, event_version),
  INSERT (org_id, account_id, role, event_version),
  UPDATE (role, status, removed_at, event_version, updated_at) ON uts.org_memberships TO uts_import;
--> statement-breakpoint
GRANT SELECT (operation_id, subject, effect_digest) ON uts.absent_membership_receipts TO uts_import;
--> statement-breakpoint
GRANT SELECT (environment, fresh_until) ON uts.web_authority_readiness TO uts_import;
--> statement-breakpoint
GRANT SELECT (intent_id, org_id, state) ON uts.web_organization_authority_holds TO uts_import;
--> statement-breakpoint
GRANT SELECT (domain) ON uts.web_organization_authority_domains TO uts_import;
--> statement-breakpoint
GRANT SELECT (intent_id, subject, state, applied_count) ON uts.authority_holds TO uts_import;
--> statement-breakpoint
GRANT SELECT (intent_id, position, effect_digest, settled_result, operation_id)
  ON uts.authority_hold_effects TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, subject, operation, reason, source_version, created_at),
  INSERT (subject, operation, reason, source_version, operation_id), DELETE
  ON uts.subject_tombstones TO uts_import;
--> statement-breakpoint
GRANT SELECT (subject, primary_email, source_version), DELETE ON uts.pending_mailbox_moves TO uts_import;
--> statement-breakpoint
GRANT SELECT (subject, target_ref, effective_ref, source_version, legacy_class),
  INSERT (subject, target_ref, effective_ref, source_version, legacy_class),
  UPDATE (effective_ref, source_version, legacy_class), DELETE ON uts.credential_removal_fences TO uts_import;
--> statement-breakpoint
GRANT SELECT (operation_id, operation, target, source_version, feed_entries, credential_target_ref,
  credential_recovery_required), INSERT (operation_id, operation, target, source_version,
  feed_entries, expires_at, credential_target_ref, credential_recovery_required)
  ON uts.subject_operations TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, status, amr), UPDATE (status, revoked_at, revoke_reason)
  ON uts.browser_sessions TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, status, amr), UPDATE (status, revoked_at, revoke_reason)
  ON uts.device_sessions TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, status, client_id, parent_grant_id, device_session_id, audit_environment),
  UPDATE (status, revoked_at, revoke_reason) ON uts.refresh_grants TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, status, amr), UPDATE (status, revoked_at, revoke_reason)
  ON uts.third_party_grant_families TO uts_import;
--> statement-breakpoint
GRANT SELECT (account_id, status), UPDATE (status, revoked_at) ON uts.third_party_consents TO uts_import;
--> statement-breakpoint
GRANT SELECT (account_id, status, amr), DELETE ON uts.authorization_codes TO uts_import;
--> statement-breakpoint
GRANT SELECT (account_id, status, amr), UPDATE (status, denied_at, approved_at, gate_pass_id,
  auth_time, amr) ON uts.device_codes TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, account_id, status, token_hash), UPDATE (status, revoked_at, revoke_reason)
  ON uts.personal_access_tokens TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, org_id, created_by, status, token_hash), UPDATE (status, flagged_at)
  ON uts.org_bot_keys TO uts_import;
--> statement-breakpoint
GRANT SELECT (account_id, status), UPDATE (status, revoked_at, updated_at)
  ON uts.ci_trust_policies TO uts_import;
--> statement-breakpoint
GRANT SELECT (account_id, status), UPDATE (status, ended_at) ON uts.sandbox_grants TO uts_import;
--> statement-breakpoint
GRANT SELECT (id, kind, subject_id, revoked_before, revoked_at, feed_expires_at),
  INSERT (kind, subject_id, revoked_before, feed_expires_at), UPDATE (revoked_before, feed_expires_at)
  ON uts.revocations TO uts_import;
--> statement-breakpoint
GRANT INSERT (account_id, kind, details, audit_event_id) ON uts.notices TO uts_import;
--> statement-breakpoint
GRANT INSERT (event_id, event_type, account_id, event) ON uts.audit_events TO uts_import;
--> statement-breakpoint
ALTER POLICY accounts_app_read ON uts.accounts TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY accounts_app_lock ON uts.accounts TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY accounts_app_erase ON uts.accounts TO uts_app, uts_import;
--> statement-breakpoint
CREATE POLICY accounts_mirror_import ON uts.accounts FOR INSERT TO uts_import WITH CHECK (
  imported_at = now() AND credential_import_version = status_version
  AND credential_import_version = email_version AND id !~ '^(uts_|bot-(ci|internal)-)'
);
--> statement-breakpoint
ALTER POLICY sign_in_methods_read ON uts.sign_in_methods TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY sign_in_methods_use ON uts.sign_in_methods TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY sign_in_methods_authority_remove ON uts.sign_in_methods TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY sign_in_methods_insert ON uts.sign_in_methods TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY passkey_credentials_read ON uts.passkey_credentials TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY passkey_credentials_use ON uts.passkey_credentials TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY passkey_credentials_authority_remove ON uts.passkey_credentials TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY passkey_credentials_insert ON uts.passkey_credentials TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY org_memberships_app_read ON uts.org_memberships TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY org_memberships_app_lock ON uts.org_memberships TO uts_app, uts_import;
--> statement-breakpoint
CREATE POLICY org_memberships_account_import ON uts.org_memberships FOR INSERT TO uts_import
  WITH CHECK (EXISTS (SELECT 1 FROM uts.accounts AS account
    WHERE account.id = account_id AND account.imported_at IS NOT NULL));
--> statement-breakpoint
ALTER POLICY subject_tombstones_read ON uts.subject_tombstones TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY subject_tombstones_insert ON uts.subject_tombstones TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY subject_tombstones_import_cleanup ON uts.subject_tombstones TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY pending_mailbox_read ON uts.pending_mailbox_moves TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY pending_mailbox_clear ON uts.pending_mailbox_moves TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY operation_read ON uts.subject_operations TO uts_app, uts_import;
--> statement-breakpoint
ALTER POLICY operation_insert ON uts.subject_operations TO uts_app, uts_import;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.is_audit_event(jsonb) TO uts_import;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION
  uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint),
  uts.import_account_guarded(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint),
  uts.import_bulk_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[]),
  uts.import_account_attested(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, boolean, text[], text),
  uts.import_bound_guided_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, boolean, text[], text, jsonb),
  uts.import_portable_account_attested(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[])
FROM uts_app;
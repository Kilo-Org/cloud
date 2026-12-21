-- Slice 12B removal: the Web-to-UTS account import and authority-hold SQL is superseded by the
-- Drizzle stores in src/subjects. The Web backfill drained to zero, so no caller remains for any
-- of these routines; the Drizzle migration gate fails on any dependency this list misses.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DROP FUNCTION uts.write_workload_audit_event(text,text,integer,integer,text,text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.web_authority_readiness_state(text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sync_unconfirmed_mailbox_move(text,uuid,text,text,text,text,bigint,boolean);
--> statement-breakpoint
DROP FUNCTION uts.sync_sso_organization(text,uuid,uuid,text,text[],text[],uts.sso_enforcement,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sync_primary_email(text,uuid,text,text,text,text,bigint,boolean);
--> statement-breakpoint
DROP FUNCTION uts.sync_primary_email_rows(text,uuid,text,text,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sync_org_membership(text,uuid,text,uuid,uts.org_role,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sync_credential_removal(text,uuid,text,jsonb,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.scope_audiences(text[]);
--> statement-breakpoint
DROP FUNCTION uts.resolve_authority_hold(text,text,text,uuid,text,text);
--> statement-breakpoint
DROP FUNCTION uts.renew_web_authority_readiness(text,bigint,bigint);
--> statement-breakpoint
DROP FUNCTION uts.remove_org_member(text,uuid,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.prepare_fresh_authority_hold(text,text,uuid,text,bigint,text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.prepare_authority_hold(text,text,uuid,text,bigint,text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.passkey_credential_ref(bytea);
--> statement-breakpoint
DROP FUNCTION uts.organization_authority_hold(text,text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.lock_organization_authority_domains(uuid,text[]);
--> statement-breakpoint
DROP FUNCTION uts.identity_credential_ref(uts.sign_in_provider,text);
--> statement-breakpoint
DROP FUNCTION uts.sync_sso_organization_rows(text,uuid,uuid,text,text[],text[],uts.sso_enforcement,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.has_qualifying_sso_method(uuid,text);
--> statement-breakpoint
DROP FUNCTION uts.bulk_import_ready(text,boolean);
--> statement-breakpoint
DROP FUNCTION uts.base64url_decode(text);
--> statement-breakpoint
DROP FUNCTION uts.apply_subject_operation(text,uuid,uts.subject_operation,text,text,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.subject_reason_allowed(uts.subject_operation,text);
--> statement-breakpoint
DROP FUNCTION uts.operation_without_account(text,uuid,uts.subject_operation,text,text,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.flag_bot_keys_of(text,text,text);
--> statement-breakpoint
DROP FUNCTION uts.delete_account(text,text,uuid,bigint);
--> statement-breakpoint
DROP FUNCTION uts.credential_reference(bytea);
--> statement-breakpoint
DROP FUNCTION uts.apply_subject_operation_rows(text,uuid,uts.subject_operation,text,text,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.apply_authority_hold_effect(text,text,text,jsonb,boolean);
--> statement-breakpoint
DROP FUNCTION uts.sync_unconfirmed_mailbox_move_unheld(text,uuid,text,text,text,text,bigint,boolean);
--> statement-breakpoint
DROP FUNCTION uts.revoke_everything_of(text,uts.revoke_reason,interval);
--> statement-breakpoint
DROP FUNCTION uts.revoke_pats_of(text,uts.revoke_reason);
--> statement-breakpoint
DROP FUNCTION uts.end_device_grants_of(text,uts.revoke_reason);
--> statement-breakpoint
DROP FUNCTION uts.end_browser_sessions_of(text,uts.revoke_reason);
--> statement-breakpoint
DROP FUNCTION uts.has_usable_sign_in_method(text,text);
--> statement-breakpoint
DROP FUNCTION uts.sso_required_for(text);
--> statement-breakpoint
DROP FUNCTION uts.end_grant(uts.client_kind,uuid,uts.revoke_reason);
--> statement-breakpoint
DROP FUNCTION uts.write_system_audit_event(text,text,integer,integer,text,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.contain_credential_recovery(text);
--> statement-breakpoint
DROP FUNCTION uts.block_in_feed(text,interval);
--> statement-breakpoint
DROP FUNCTION uts.sync_primary_email_unheld(text,uuid,text,text,text,text,bigint,boolean);
--> statement-breakpoint
DROP FUNCTION uts.sync_org_membership_unheld(text,uuid,text,uuid,uts.org_role,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sync_org_membership_before_absence_receipt(text,uuid,text,uuid,uts.org_role,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sync_credential_removal_unheld(text,uuid,text,jsonb,text,text,bigint);
--> statement-breakpoint
DROP FUNCTION uts.sso_domain_lock_key(text);
--> statement-breakpoint
DROP FUNCTION uts.restore_held_account(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.repeated_operation(uuid,uts.subject_operation,text);
--> statement-breakpoint
DROP FUNCTION uts.record_operation(uuid,uts.subject_operation,text,bigint,jsonb);
--> statement-breakpoint
DROP FUNCTION uts.mask_held_account(text,uuid);
--> statement-breakpoint
DROP FUNCTION uts.apply_subject_operation_unheld(text,uuid,uts.subject_operation,text,text,text,text,bigint);

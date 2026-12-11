CREATE SCHEMA "uts";
--> statement-breakpoint
CREATE TYPE "uts"."account_status" AS ENUM('active', 'blocked');--> statement-breakpoint
CREATE TYPE "uts"."attestation_state" AS ENUM('verifying', 'attested', 'refused', 'exempt');--> statement-breakpoint
CREATE TYPE "uts"."attestation_type" AS ENUM('app_attest_key', 'app_attest_assertion', 'play_integrity');--> statement-breakpoint
CREATE TYPE "uts"."auth_method" AS ENUM('oauth', 'sso', 'email_link', 'email_code', 'passkey', 'device_grant', 'native', 'access_code', 'legacy_session');--> statement-breakpoint
CREATE TYPE "uts"."bot_key_status" AS ENUM('active', 'flagged', 'kept', 'revoked');--> statement-breakpoint
CREATE TYPE "uts"."client_class" AS ENUM('desktop', 'mobile');--> statement-breakpoint
CREATE TYPE "uts"."client_kind" AS ENUM('first_party', 'third_party');--> statement-breakpoint
CREATE TYPE "uts"."client_status" AS ENUM('active', 'blocked');--> statement-breakpoint
CREATE TYPE "uts"."code_status" AS ENUM('issued', 'consumed');--> statement-breakpoint
CREATE TYPE "uts"."credential_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TYPE "uts"."device_code_status" AS ENUM('pending', 'approved', 'denied', 'consumed');--> statement-breakpoint
CREATE TYPE "uts"."email_code_address" AS ENUM('current', 'new');--> statement-breakpoint
CREATE TYPE "uts"."email_code_limit_status" AS ENUM('open', 'stopped');--> statement-breakpoint
CREATE TYPE "uts"."email_code_purpose" AS ENUM('sign_in', 'tier_a');--> statement-breakpoint
CREATE TYPE "uts"."email_code_status" AS ENUM('pending', 'consumed', 'exhausted');--> statement-breakpoint
CREATE TYPE "uts"."gate_check" AS ENUM('recent_sign_in', 'passkey', 'email_code', 'email_code_new');--> statement-breakpoint
CREATE TYPE "uts"."gate_pass_status" AS ENUM('open', 'consumed');--> statement-breakpoint
CREATE TYPE "uts"."gate_tier" AS ENUM('a', 'b');--> statement-breakpoint
CREATE TYPE "uts"."gated_action" AS ENUM('passkey_add', 'passkey_remove', 'method_add', 'method_remove', 'email_change', 'pat_create', 'bot_key_create', 'ci_policy_create', 'device_approve', 'third_party_approve', 'bot_key_keep');--> statement-breakpoint
CREATE TYPE "uts"."grant_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TYPE "uts"."membership_status" AS ENUM('active', 'removed');--> statement-breakpoint
CREATE TYPE "uts"."notice_attempt_outcome" AS ENUM('sent', 'no_target', 'not_configured', 'retryable_failure', 'permanent_failure');--> statement-breakpoint
CREATE TYPE "uts"."notice_channel" AS ENUM('push', 'email', 'in_app');--> statement-breakpoint
CREATE TYPE "uts"."notice_delivery" AS ENUM('pending', 'sending', 'delivered', 'failed');--> statement-breakpoint
CREATE TYPE "uts"."notice_kind" AS ENUM('new_device_network', 'sign_in_method_changed', 'primary_email_changed', 'credential_created', 'device_sign_in_approved', 'ci_trust_policy_changed', 'third_party_client_approved', 'sessions_revoked', 'suspicious_sign_in', 'sign_in_code_stopped', 'bot_key_flagged');--> statement-breakpoint
CREATE TYPE "uts"."org_role" AS ENUM('owner', 'admin', 'member', 'billing_manager');--> statement-breakpoint
CREATE TYPE "uts"."revocation_kind" AS ENUM('subject', 'session', 'grant', 'third_party_family', 'pat', 'bot_key', 'sandbox_grant', 'kid', 'blocked_account', 'unblocked_account', 'workflow_grant', 'runtime_lease');--> statement-breakpoint
CREATE TYPE "uts"."revoke_reason" AS ENUM('sign_out', 'user_revoke', 'admin_revoke', 'org_admin_revoke', 'account_blocked', 'member_removed', 'credential_change', 'reuse_detected', 'session_ended', 'client_blocked', 'account_recovery', 'account_reset', 'account_deleted', 'staff_signout', 'workos_relink', 'scim_mailbox_move', 'apple_consent_revoked', 'staff_api_reset', 'replaced');--> statement-breakpoint
CREATE TYPE "uts"."sandbox_grant_status" AS ENUM('active', 'ended');--> statement-breakpoint
CREATE TYPE "uts"."session_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TYPE "uts"."sign_in_intent" AS ENUM('sign_in', 'link');--> statement-breakpoint
CREATE TYPE "uts"."sign_in_provider" AS ENUM('google', 'openai', 'anthropic', 'anaconda', 'apple', 'github', 'gitlab', 'discord', 'linkedin', 'workos', 'email');--> statement-breakpoint
CREATE TYPE "uts"."sign_in_session_kind" AS ENUM('browser', 'device');--> statement-breakpoint
CREATE TYPE "uts"."sso_connection_status" AS ENUM('active', 'inactive');--> statement-breakpoint
CREATE TYPE "uts"."sso_domain_status" AS ENUM('pending', 'verified');--> statement-breakpoint
CREATE TYPE "uts"."sso_enforcement" AS ENUM('off', 'optional', 'required');--> statement-breakpoint
CREATE TYPE "uts"."step_up_purpose" AS ENUM('gate', 'admin');--> statement-breakpoint
CREATE TYPE "uts"."subject_operation" AS ENUM('revoke', 'unblock', 'end_browser_sessions', 'end_device_sessions', 'revoke_api_credentials', 'email_sync', 'membership_sync', 'sso_organization_sync', 'credential_removal_sync');--> statement-breakpoint
CREATE TYPE "uts"."ticket_purpose" AS ENUM('sign_in', 'stream', 'terminal', 'preview', 'dispatch', 'download');--> statement-breakpoint
CREATE TYPE "uts"."webauthn_ceremony" AS ENUM('registration', 'sign_in', 'step_up');--> statement-breakpoint
CREATE SEQUENCE "uts"."refresh_grants_widget_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "uts"."absent_membership_receipts" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"subject" "uts.account_id" NOT NULL,
	"effect_digest" "uts.sha256" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uts"."account_user_code_failures" (
	"account_id" "uts.account_id" PRIMARY KEY NOT NULL,
	"failures" smallint NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "account_user_code_failures_failures_check" CHECK (((failures >= 1) AND (failures <= 10)))
);
--> statement-breakpoint
CREATE TABLE "uts"."accounts" (
	"id" "uts.account_id" PRIMARY KEY NOT NULL,
	"primary_email" "uts.email" NOT NULL,
	"status" "uts"."account_status" DEFAULT 'active'::uts.account_status NOT NULL,
	"blocked_at" timestamp with time zone,
	"event_version" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sign_in_denied_audited_at" timestamp with time zone,
	"imported_at" timestamp with time zone,
	"revoked_before" timestamp with time zone,
	"status_version" bigint DEFAULT 0 NOT NULL,
	"email_version" bigint DEFAULT 0 NOT NULL,
	"credential_import_version" bigint,
	"credential_recovery_required" boolean DEFAULT false NOT NULL,
	CONSTRAINT "accounts_event_version_check" CHECK ((event_version >= 0)),
	CONSTRAINT "accounts_status_shape" CHECK (((status = 'blocked'::uts.account_status) = (blocked_at IS NOT NULL))),
	CONSTRAINT "accounts_status_version_check" CHECK (((status_version >= 0) AND (status_version <= '9007199254740991'::bigint))),
	CONSTRAINT "accounts_email_version_check" CHECK (((email_version >= 0) AND (email_version <= '9007199254740991'::bigint))),
	CONSTRAINT "accounts_credential_import_version_check" CHECK (((credential_import_version >= 0) AND (credential_import_version <= '9007199254740991'::bigint))),
	CONSTRAINT "credential_recovery_stays_blocked" CHECK (((NOT credential_recovery_required) OR (status = 'blocked'::uts.account_status)))
);
--> statement-breakpoint
CREATE TABLE "uts"."app_account_events" (
	"event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_type" text NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"primary_email" "uts.email" NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "app_account_events_account_key" UNIQUE("account_id","event_type"),
	CONSTRAINT "app_account_events_event_type_check" CHECK ((event_type = 'user.created'::text)),
	CONSTRAINT "app_account_events_created_id" CHECK (((account_id)::text ~ '^uts_[a-z2-7]{26}$'::text))
);
--> statement-breakpoint
CREATE TABLE "uts"."app_attest_keys" (
	"key_id" "uts.sha256" PRIMARY KEY NOT NULL,
	"public_key" "bytea" NOT NULL,
	"sign_count" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_attest_keys_public_key_check" CHECK (((octet_length(public_key) = 65) AND (get_byte(public_key, 0) = 4))),
	CONSTRAINT "app_attest_keys_sign_count_check" CHECK (((sign_count >= 0) AND (sign_count <= '4294967295'::bigint))),
	CONSTRAINT "app_attest_keys_key_id_of_point" CHECK (((key_id)::bytea = sha256(public_key)))
);
--> statement-breakpoint
CREATE TABLE "uts"."audit_relay_watermarks" (
	"shard" smallint PRIMARY KEY NOT NULL,
	"last_txid" "xid8" DEFAULT '0'::xid8 NOT NULL,
	"last_id" bigint DEFAULT 0 NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_relay_watermarks_shard_check" CHECK (((shard >= 0) AND (shard <= 7))),
	CONSTRAINT "audit_relay_watermarks_last_id_check" CHECK ((last_id >= 0)),
	CONSTRAINT "audit_relay_watermarks_last_seq_check" CHECK ((last_seq >= 0))
);
--> statement-breakpoint
CREATE TABLE "uts"."authority_hold_effects" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"effect_kind" text NOT NULL,
	"effect_digest" "uts.sha256" NOT NULL,
	"settled_result" jsonb,
	CONSTRAINT "authority_hold_effects_intent_id_position_key" UNIQUE("intent_id","position"),
	CONSTRAINT "authority_hold_effects_position_check" CHECK ((("position" >= 1) AND ("position" <= 64)))
);
--> statement-breakpoint
CREATE TABLE "uts"."authority_holds" (
	"intent_id" uuid PRIMARY KEY NOT NULL,
	"subject" "uts.account_id" NOT NULL,
	"predecessor_version" bigint NOT NULL,
	"last_version" bigint NOT NULL,
	"batch_digest" "uts.sha256" NOT NULL,
	"state" text NOT NULL,
	"applied_count" integer DEFAULT 0 NOT NULL,
	"saved_status" "uts"."account_status",
	"saved_blocked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "authority_holds_predecessor_version_check" CHECK ((predecessor_version >= 0)),
	CONSTRAINT "authority_holds_check" CHECK (((last_version >= (predecessor_version + 1)) AND (last_version <= '9007199254740991'::bigint))),
	CONSTRAINT "authority_holds_state_check" CHECK ((state = ANY (ARRAY['prepared'::text, 'committed'::text, 'aborted'::text]))),
	CONSTRAINT "authority_holds_check1" CHECK (((applied_count >= 0) AND (applied_count <= (last_version - predecessor_version)))),
	CONSTRAINT "authority_holds_check2" CHECK (((state = 'prepared'::text) = (resolved_at IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."authorization_codes" (
	"code_hash" "uts.sha256" PRIMARY KEY NOT NULL,
	"client_id" "uts.client_id" NOT NULL,
	"client_kind" "uts"."client_kind" NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"browser_session_id" uuid,
	"redirect_uri" text NOT NULL,
	"resources" "uts.audience"[] DEFAULT '{}'::uts.audience[] NOT NULL,
	"scopes" "uts.scope_set" NOT NULL,
	"org_id" uuid,
	"code_challenge" "uts.pkce_challenge" NOT NULL,
	"dpop_jkt" "uts.sha256",
	"auth_time" timestamp with time zone NOT NULL,
	"amr" "uts"."auth_method"[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."code_status" DEFAULT 'issued'::uts.code_status NOT NULL,
	"consumed_at" timestamp with time zone,
	"consent_id" uuid,
	"grant_id" uuid,
	"selected_sso_connection" text,
	"selected_sso_organization" text,
	"selected_sso_activation" uuid,
	CONSTRAINT "authorization_codes_redirect_uri_check" CHECK (((length(redirect_uri) >= 1) AND (length(redirect_uri) <= 2048))),
	CONSTRAINT "authorization_codes_resources_check" CHECK (((cardinality(resources) <= 8) AND (array_position(resources, (NULL::text)::uts.audience) IS NULL))),
	CONSTRAINT "authorization_codes_amr_check" CHECK ((((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "authorization_codes_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:01:00'::interval)))),
	CONSTRAINT "authorization_codes_status_shape" CHECK (((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL))),
	CONSTRAINT "authorization_codes_consent_shape" CHECK (((client_kind = 'third_party'::uts.client_kind) = (consent_id IS NOT NULL))),
	CONSTRAINT "authorization_codes_grant_shape" CHECK (((status = 'consumed'::uts.code_status) = (grant_id IS NOT NULL))),
	CONSTRAINT "authorization_codes_dpop_shape" CHECK (
CASE
    WHEN (client_kind = 'third_party'::uts.client_kind) THEN true
    WHEN ((client_id)::text = 'kilo-web'::text) THEN ((dpop_jkt IS NULL) AND (browser_session_id IS NOT NULL))
    ELSE (dpop_jkt IS NOT NULL)
END),
	CONSTRAINT "authorization_codes_selected_sso_shape" CHECK (((num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 3) OR ((org_id IS NOT NULL) AND (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 0))))
);
--> statement-breakpoint
CREATE TABLE "uts"."bot_runtime_delegations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"work_grant_id" uuid NOT NULL,
	"launch_scope" text NOT NULL,
	"launch_issued_at" timestamp with time zone NOT NULL,
	"launch_kid" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"pepper_generation" integer NOT NULL,
	"pepper_tag" "bytea" NOT NULL,
	"revoked_at" timestamp with time zone,
	"automation_source" jsonb,
	CONSTRAINT "bot_runtime_delegations_environment_check" CHECK ((environment = ANY (ARRAY['production'::text, 'development'::text]))),
	CONSTRAINT "bot_runtime_delegations_pepper_generation_check" CHECK ((pepper_generation > 0)),
	CONSTRAINT "bot_runtime_delegations_pepper_tag_check" CHECK ((octet_length(pepper_tag) = 32))
);
--> statement-breakpoint
CREATE TABLE "uts"."bot_runtime_stops" (
	"environment" text NOT NULL,
	"id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "bot_runtime_stops_pkey" PRIMARY KEY("environment","id"),
	CONSTRAINT "bot_runtime_stops_environment_check" CHECK ((environment = ANY (ARRAY['production'::text, 'development'::text])))
);
--> statement-breakpoint
CREATE TABLE "uts"."browser_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"token_hash" "uts.sha256",
	"auth_time" timestamp with time zone NOT NULL,
	"amr" "uts"."auth_method"[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"user_agent" text,
	"client_ip" "inet",
	"asn" integer,
	"country" "uts.country_code",
	"city" text,
	"status" "uts"."session_status" DEFAULT 'active'::uts.session_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" "uts"."revoke_reason",
	"denied_audited_at" timestamp with time zone,
	"cleanup_kept_at" timestamp with time zone,
	"device_key_hash" "uts.sha256",
	"handle_hash" "uts.sha256",
	"handle_issued_at" timestamp with time zone,
	"handle_auth_time" timestamp with time zone,
	"handle_amr" "uts"."auth_method"[],
	"sso_connection_id" text,
	"sso_organization_id" text,
	"selected_sso_activation" uuid,
	CONSTRAINT "browser_sessions_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "browser_sessions_handle_hash_key" UNIQUE("handle_hash"),
	CONSTRAINT "browser_sessions_user_agent_check" CHECK ((length(user_agent) <= 512)),
	CONSTRAINT "browser_sessions_amr_check" CHECK ((((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "browser_sessions_asn_check" CHECK ((asn > 0)),
	CONSTRAINT "browser_sessions_city_check" CHECK ((length(city) <= 128)),
	CONSTRAINT "browser_sessions_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '30 days'::interval)) AND (idle_expires_at <= expires_at) AND (idle_expires_at <= (last_seen_at + '14 days'::interval)))),
	CONSTRAINT "browser_sessions_status_shape" CHECK ((((status = 'active'::uts.session_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.session_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))),
	CONSTRAINT "browser_sessions_handle_amr_check" CHECK ((((cardinality(handle_amr) >= 1) AND (cardinality(handle_amr) <= 8)) AND (array_position(handle_amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "browser_sessions_sso_connection_id_check" CHECK (((length(sso_connection_id) >= 1) AND (length(sso_connection_id) <= 255))),
	CONSTRAINT "browser_sessions_sso_organization_id_check" CHECK (((length(sso_organization_id) >= 1) AND (length(sso_organization_id) <= 255))),
	CONSTRAINT "browser_sessions_handle_shape" CHECK ((num_nulls(handle_hash, handle_issued_at, handle_auth_time, handle_amr) = ANY (ARRAY[0, 4]))),
	CONSTRAINT "browser_sessions_holder" CHECK (((token_hash IS NOT NULL) OR (handle_hash IS NOT NULL))),
	CONSTRAINT "browser_sessions_sso_shape" CHECK ((((sso_connection_id IS NULL) OR ('sso'::uts.auth_method = ANY (amr))) AND ((sso_organization_id IS NULL) OR (sso_connection_id IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "uts"."ci_trust_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"org_id" uuid,
	"gate_pass_id" uuid NOT NULL,
	"gate_pass_action" "uts"."gated_action" GENERATED ALWAYS AS ('ci_policy_create'::uts.gated_action) STORED NOT NULL,
	"repository" text NOT NULL,
	"repository_id" bigint NOT NULL,
	"ref_pattern" text,
	"environment" text,
	"audience" "uts.audience" NOT NULL,
	"scopes" "uts.scope_set" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" "uts"."credential_status" DEFAULT 'active'::uts.credential_status NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "ci_trust_policies_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "ci_trust_policies_repository_check" CHECK ((repository ~ '^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$'::text)),
	CONSTRAINT "ci_trust_policies_repository_id_check" CHECK ((repository_id > 0)),
	CONSTRAINT "ci_trust_policies_ref_pattern_check" CHECK (((length(ref_pattern) >= 1) AND (length(ref_pattern) <= 255))),
	CONSTRAINT "ci_trust_policies_environment_check" CHECK (((length(environment) >= 1) AND (length(environment) <= 255))),
	CONSTRAINT "ci_trust_policies_status_shape" CHECK (((status = 'revoked'::uts.credential_status) = (revoked_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."code_attestations" (
	"code_hash" "uts.sha256" PRIMARY KEY NOT NULL,
	"attestation_type" "uts"."attestation_type",
	"key_id" "uts.sha256",
	"state" "uts"."attestation_state" DEFAULT 'verifying'::uts.attestation_state NOT NULL,
	"claim_id" uuid NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "code_attestations_settled_shape" CHECK (((state = 'verifying'::uts.attestation_state) = (settled_at IS NULL))),
	CONSTRAINT "code_attestations_type_shape" CHECK (((state = 'exempt'::uts.attestation_state) = (attestation_type IS NULL))),
	CONSTRAINT "code_attestations_key_shape" CHECK (
CASE
    WHEN (attestation_type IS NULL) THEN (key_id IS NULL)
    ELSE ((attestation_type = 'play_integrity'::uts.attestation_type) = (key_id IS NULL))
END)
);
--> statement-breakpoint
CREATE TABLE "uts"."credential_removal_fences" (
	"subject" "uts.account_id" NOT NULL,
	"target_ref" "uts.sha256" NOT NULL,
	"effective_ref" "uts.sha256",
	"source_version" bigint NOT NULL,
	"legacy_class" text,
	CONSTRAINT "credential_removal_fences_pkey" PRIMARY KEY("subject","target_ref"),
	CONSTRAINT "credential_removal_fences_source_version_check" CHECK (((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))),
	CONSTRAINT "credential_removal_fences_legacy_class_check" CHECK ((legacy_class = ANY (ARRAY['passkey'::text, 'sso'::text])))
);
--> statement-breakpoint
CREATE TABLE "uts"."device_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"device_code_hash" "uts.sha256" NOT NULL,
	"user_code_hash" "uts.sha256" NOT NULL,
	"client_id" "uts.client_id" NOT NULL,
	"scopes" "uts.scope_set" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"poll_interval_seconds" smallint DEFAULT 5 NOT NULL,
	"last_polled_at" timestamp with time zone,
	"user_agent" text,
	"client_ip" "inet",
	"asn" integer,
	"country" "uts.country_code",
	"city" text,
	"status" "uts"."device_code_status" DEFAULT 'pending'::uts.device_code_status NOT NULL,
	"account_id" "uts.account_id",
	"gate_pass_id" uuid,
	"gate_pass_action" "uts"."gated_action" GENERATED ALWAYS AS ('device_approve'::uts.gated_action) STORED NOT NULL,
	"approved_at" timestamp with time zone,
	"denied_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"auth_time" timestamp with time zone,
	"amr" "uts"."auth_method"[],
	"grant_id" uuid,
	"dpop_jkt" "uts.sha256",
	"anonymous_writer" "inet" GENERATED ALWAYS AS (uts.anonymous_writer(client_ip)) STORED,
	CONSTRAINT "device_codes_device_code_hash_key" UNIQUE("device_code_hash"),
	CONSTRAINT "device_codes_user_code_hash_key" UNIQUE("user_code_hash"),
	CONSTRAINT "device_codes_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "device_codes_poll_interval_seconds_check" CHECK (((poll_interval_seconds >= 1) AND (poll_interval_seconds <= 60))),
	CONSTRAINT "device_codes_user_agent_check" CHECK ((length(user_agent) <= 512)),
	CONSTRAINT "device_codes_asn_check" CHECK ((asn > 0)),
	CONSTRAINT "device_codes_city_check" CHECK ((length(city) <= 128)),
	CONSTRAINT "device_codes_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:10:00'::interval)))),
	CONSTRAINT "device_codes_status_shape" CHECK (
CASE status
    WHEN 'pending'::uts.device_code_status THEN ((account_id IS NULL) AND (gate_pass_id IS NULL) AND (approved_at IS NULL) AND (denied_at IS NULL) AND (consumed_at IS NULL))
    WHEN 'approved'::uts.device_code_status THEN ((account_id IS NOT NULL) AND (gate_pass_id IS NOT NULL) AND (approved_at IS NOT NULL) AND (denied_at IS NULL) AND (consumed_at IS NULL))
    WHEN 'denied'::uts.device_code_status THEN ((account_id IS NOT NULL) AND (gate_pass_id IS NULL) AND (approved_at IS NULL) AND (denied_at IS NOT NULL) AND (consumed_at IS NULL))
    ELSE ((account_id IS NOT NULL) AND (gate_pass_id IS NOT NULL) AND (approved_at IS NOT NULL) AND (denied_at IS NULL) AND (consumed_at IS NOT NULL))
END),
	CONSTRAINT "device_codes_amr_check" CHECK ((((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "device_codes_approval_shape" CHECK (((status = ANY (ARRAY['approved'::uts.device_code_status, 'consumed'::uts.device_code_status])) = ((auth_time IS NOT NULL) AND (amr IS NOT NULL)))),
	CONSTRAINT "device_codes_grant_shape" CHECK (((status = 'consumed'::uts.device_code_status) = ((grant_id IS NOT NULL) AND (dpop_jkt IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "uts"."device_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"client_class" "uts"."client_class" NOT NULL,
	"device_label" text NOT NULL,
	"platform" text NOT NULL,
	"auth_time" timestamp with time zone NOT NULL,
	"amr" "uts"."auth_method"[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"client_ip" "inet",
	"asn" integer,
	"country" "uts.country_code",
	"city" text,
	"status" "uts"."session_status" DEFAULT 'active'::uts.session_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" "uts"."revoke_reason",
	CONSTRAINT "device_sessions_device_label_check" CHECK (((length(device_label) >= 1) AND (length(device_label) <= 128))),
	CONSTRAINT "device_sessions_platform_check" CHECK (((length(platform) >= 1) AND (length(platform) <= 64))),
	CONSTRAINT "device_sessions_amr_check" CHECK ((((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "device_sessions_asn_check" CHECK ((asn > 0)),
	CONSTRAINT "device_sessions_city_check" CHECK ((length(city) <= 128)),
	CONSTRAINT "device_sessions_status_shape" CHECK ((((status = 'active'::uts.session_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.session_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "uts"."discord_run_stream_tickets" (
	"ticket_hash" "bytea" PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "discord_run_stream_tickets_ticket_hash_check" CHECK ((octet_length(ticket_hash) = 32))
);
--> statement-breakpoint
CREATE TABLE "uts"."discord_run_streams" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"reference" uuid DEFAULT gen_random_uuid() NOT NULL,
	"kilo_session_id" text NOT NULL,
	"payer_id" text NOT NULL,
	"payer_org" uuid,
	CONSTRAINT "discord_run_streams_reference_key" UNIQUE("reference")
);
--> statement-breakpoint
CREATE TABLE "uts"."dpop_proofs" (
	"jkt" "uts.sha256" NOT NULL,
	"jti" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "dpop_proofs_pkey" PRIMARY KEY("jkt","jti"),
	CONSTRAINT "dpop_proofs_jti_check" CHECK (((length(jti) >= 16) AND (length(jti) <= 128)))
);
--> statement-breakpoint
CREATE TABLE "uts"."email_code_limits" (
	"purpose" "uts"."email_code_purpose" NOT NULL,
	"email_hash" "uts.sha256" NOT NULL,
	"hour_started_at" timestamp with time zone NOT NULL,
	"sent_in_hour" smallint DEFAULT 0 NOT NULL,
	"day_started_at" timestamp with time zone NOT NULL,
	"failures_in_day" smallint DEFAULT 0 NOT NULL,
	"status" "uts"."email_code_limit_status" DEFAULT 'open'::uts.email_code_limit_status NOT NULL,
	"stopped_until" timestamp with time zone,
	"links_in_hour" smallint DEFAULT 0 NOT NULL,
	CONSTRAINT "email_code_limits_pkey" PRIMARY KEY("purpose","email_hash"),
	CONSTRAINT "email_code_limits_sent_in_hour_check" CHECK (((sent_in_hour >= 0) AND (sent_in_hour <= 5))),
	CONSTRAINT "email_code_limits_failures_in_day_check" CHECK ((failures_in_day >= 0)),
	CONSTRAINT "email_code_limits_status_shape" CHECK ((((status = 'open'::uts.email_code_limit_status) AND (stopped_until IS NULL)) OR ((status = 'stopped'::uts.email_code_limit_status) AND (purpose = 'sign_in'::uts.email_code_purpose) AND (stopped_until IS NOT NULL)))),
	CONSTRAINT "email_code_limits_links_in_hour_check" CHECK (((links_in_hour >= 0) AND (links_in_hour <= 5)))
);
--> statement-breakpoint
CREATE TABLE "uts"."email_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purpose" "uts"."email_code_purpose" NOT NULL,
	"email_hash" "uts.sha256" NOT NULL,
	"account_id" "uts.account_id",
	"code_hash" "uts.sha256",
	"attempts" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."email_code_status" DEFAULT 'pending'::uts.email_code_status NOT NULL,
	"consumed_at" timestamp with time zone,
	"address" "uts"."email_code_address",
	"email" "uts.email",
	"link_hash" "uts.sha256",
	"return_to" text,
	"binder_hash" "uts.sha256",
	CONSTRAINT "email_codes_link_hash_key" UNIQUE("link_hash"),
	CONSTRAINT "email_codes_attempts_check" CHECK (((attempts >= 0) AND (attempts <= 5))),
	CONSTRAINT "email_codes_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:10:00'::interval)))),
	CONSTRAINT "email_codes_account_shape" CHECK (((purpose = 'sign_in'::uts.email_code_purpose) OR (account_id IS NOT NULL))),
	CONSTRAINT "email_codes_status_shape" CHECK (
CASE status
    WHEN 'pending'::uts.email_code_status THEN ((attempts < 5) AND (consumed_at IS NULL))
    WHEN 'consumed'::uts.email_code_status THEN (consumed_at IS NOT NULL)
    ELSE ((attempts = 5) AND (consumed_at IS NULL))
END),
	CONSTRAINT "email_codes_address_shape" CHECK (((purpose = 'tier_a'::uts.email_code_purpose) = (address IS NOT NULL))),
	CONSTRAINT "email_codes_return_to_check" CHECK (((length(return_to) <= 4096) AND (return_to ~ '^/([^/\\]|$)'::text))),
	CONSTRAINT "email_codes_purpose_shape" CHECK (
CASE purpose
    WHEN 'sign_in'::uts.email_code_purpose THEN ((email IS NOT NULL) AND (link_hash IS NOT NULL) AND (return_to IS NOT NULL) AND (binder_hash IS NOT NULL))
    ELSE ((email IS NULL) AND (link_hash IS NULL) AND (return_to IS NULL) AND (binder_hash IS NULL) AND (code_hash IS NOT NULL))
END)
);
--> statement-breakpoint
CREATE TABLE "uts"."gate_passes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"browser_session_id" uuid,
	"device_session_id" uuid,
	"tier" "uts"."gate_tier" NOT NULL,
	"action" "uts"."gated_action" NOT NULL,
	"satisfied_by" "uts"."gate_check"[] NOT NULL,
	"passed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."gate_pass_status" DEFAULT 'open'::uts.gate_pass_status NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "gate_passes_account_action_key" UNIQUE("id","account_id","action"),
	CONSTRAINT "gate_passes_lifetime" CHECK (((expires_at > passed_at) AND (expires_at <= (passed_at + '00:10:00'::interval)))),
	CONSTRAINT "gate_passes_satisfied_by_check" CHECK ((array_position(satisfied_by, NULL::uts.gate_check) IS NULL)),
	CONSTRAINT "gate_passes_one_session" CHECK ((num_nonnulls(browser_session_id, device_session_id) = 1)),
	CONSTRAINT "gate_passes_tier_action" CHECK (((tier = 'a'::uts.gate_tier) = (action = ANY (ARRAY['passkey_add'::uts.gated_action, 'passkey_remove'::uts.gated_action, 'method_add'::uts.gated_action, 'method_remove'::uts.gated_action, 'email_change'::uts.gated_action])))),
	CONSTRAINT "gate_passes_requirement" CHECK (
CASE tier
    WHEN 'a'::uts.gate_tier THEN ((satisfied_by @> ARRAY['recent_sign_in'::uts.gate_check, 'email_code'::uts.gate_check]) AND ((action <> 'email_change'::uts.gated_action) OR (satisfied_by @> ARRAY['email_code_new'::uts.gate_check])))
    ELSE (satisfied_by && ARRAY['recent_sign_in'::uts.gate_check, 'passkey'::uts.gate_check])
END),
	CONSTRAINT "gate_passes_status_shape" CHECK (((status = 'consumed'::uts.gate_pass_status) = (consumed_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."guided_mailbox_import_proofs" (
	"account_id" "uts.account_id" PRIMARY KEY NOT NULL,
	"mailbox_fingerprint" "uts.sha256" NOT NULL,
	"email_version" bigint NOT NULL,
	CONSTRAINT "guided_mailbox_import_proofs_email_version_check" CHECK (((email_version >= 0) AND (email_version <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
CREATE TABLE "uts"."guided_provider_attempts" (
	"environment" text NOT NULL,
	"intent_id" uuid NOT NULL,
	"provider" "uts"."sign_in_provider" NOT NULL,
	"registration" text NOT NULL,
	"launch_hash" "bytea" NOT NULL,
	"state_hash" "bytea",
	"binder_hash" "bytea",
	"expires_at" timestamp with time zone NOT NULL,
	"callback_started_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"subject" text,
	"issuer" text,
	"verified_email" text,
	"app_organization_id" uuid,
	"workos_organization_id" text,
	"workos_connection_id" text,
	"sso_verified_domain" text,
	"completion_hash" "bytea",
	"claimed_at" timestamp with time zone,
	"flow_id" uuid,
	"import_account_id" "uts.account_id",
	"import_web_flow_id" uuid,
	"import_legacy_provider_subject" text,
	CONSTRAINT "guided_provider_attempts_pkey" PRIMARY KEY("environment","intent_id"),
	CONSTRAINT "guided_provider_attempts_launch_hash_key" UNIQUE("launch_hash"),
	CONSTRAINT "guided_provider_attempts_state_hash_key" UNIQUE("state_hash"),
	CONSTRAINT "guided_provider_attempts_provider_check" CHECK ((provider = ANY (ARRAY['anaconda'::uts.sign_in_provider, 'anthropic'::uts.sign_in_provider, 'apple'::uts.sign_in_provider, 'gitlab'::uts.sign_in_provider, 'linkedin'::uts.sign_in_provider, 'openai'::uts.sign_in_provider, 'workos'::uts.sign_in_provider]))),
	CONSTRAINT "guided_provider_attempts_check" CHECK ((((provider = 'workos'::uts.sign_in_provider) AND (num_nulls(app_organization_id, workos_organization_id, workos_connection_id) = 0)) OR ((provider <> 'workos'::uts.sign_in_provider) AND (num_nonnulls(app_organization_id, workos_organization_id, workos_connection_id) = 0)))),
	CONSTRAINT "guided_import_binding_complete" CHECK ((num_nulls(import_account_id, import_web_flow_id, import_legacy_provider_subject) = ANY (ARRAY[0, 3])))
);
--> statement-breakpoint
CREATE TABLE "uts"."guided_resume_grants" (
	"environment" text NOT NULL,
	"intent_id" uuid NOT NULL,
	"flow_id" uuid NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"resume_hash" "bytea" NOT NULL,
	CONSTRAINT "guided_resume_grants_pkey" PRIMARY KEY("environment","intent_id")
);
--> statement-breakpoint
CREATE TABLE "uts"."guided_signin_continuations" (
	"environment" text NOT NULL,
	"flow_id" uuid PRIMARY KEY NOT NULL,
	"binder_hash" "bytea" NOT NULL,
	"return_to" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "guided_signin_continuations_return_to_check" CHECK ((length(return_to) <= 4096))
);
--> statement-breakpoint
CREATE TABLE "uts"."known_devices" (
	"account_id" "uts.account_id" NOT NULL,
	"device_key" "uts.sha256" NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "known_devices_pkey" PRIMARY KEY("account_id","device_key"),
	CONSTRAINT "known_devices_seen_order" CHECK ((first_seen_at <= last_seen_at))
);
--> statement-breakpoint
CREATE TABLE "uts"."known_networks" (
	"account_id" "uts.account_id" NOT NULL,
	"network_key" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "known_networks_pkey" PRIMARY KEY("account_id","network_key"),
	CONSTRAINT "known_networks_network_key_check" CHECK ((network_key ~ '^(as[0-9]{1,10}|net:[0-9a-f.:]{1,45}/(24|48))$'::text)),
	CONSTRAINT "known_networks_seen_order" CHECK ((first_seen_at <= last_seen_at))
);
--> statement-breakpoint
CREATE TABLE "uts"."network_email_code_failures" (
	"client_network" "inet" PRIMARY KEY NOT NULL,
	"failures" smallint NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "network_email_code_failures_client_network_check" CHECK ((client_network = (network(client_network))::inet)),
	CONSTRAINT "network_email_code_failures_failures_check" CHECK (((failures >= 1) AND (failures <= 30)))
);
--> statement-breakpoint
CREATE TABLE "uts"."network_user_code_failures" (
	"client_network" "inet" PRIMARY KEY NOT NULL,
	"failures" smallint NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "network_user_code_failures_client_network_check" CHECK ((client_network = (network(client_network))::inet)),
	CONSTRAINT "network_user_code_failures_failures_check" CHECK (((failures >= 1) AND (failures <= 30)))
);
--> statement-breakpoint
CREATE TABLE "uts"."notice_attempts" (
	"notice_id" uuid NOT NULL,
	"round" smallint NOT NULL,
	"position" smallint NOT NULL,
	"channel" "uts"."notice_channel" NOT NULL,
	"outcome" "uts"."notice_attempt_outcome" NOT NULL,
	"attempted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notice_attempts_pkey" PRIMARY KEY("notice_id","round","position"),
	CONSTRAINT "notice_attempts_channel_once" UNIQUE("notice_id","round","channel"),
	CONSTRAINT "notice_attempts_round_check" CHECK (((round >= 1) AND (round <= 3))),
	CONSTRAINT "notice_attempts_position_check" CHECK ((("position" >= 1) AND ("position" <= 2))),
	CONSTRAINT "notice_attempts_channel_check" CHECK ((channel <> 'in_app'::uts.notice_channel))
);
--> statement-breakpoint
CREATE TABLE "uts"."notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"kind" "uts"."notice_kind" NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"audit_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivery" "uts"."notice_delivery" DEFAULT 'pending'::uts.notice_delivery NOT NULL,
	"delivered_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rounds" smallint DEFAULT 0 NOT NULL,
	"claim_id" uuid,
	"claimed_at" timestamp with time zone,
	"recipient_email" "uts.email",
	"old_email" "uts.email",
	CONSTRAINT "notices_details_check" CHECK (((jsonb_typeof(details) = 'object'::text) AND (octet_length((details)::text) <= 2048))),
	CONSTRAINT "notices_rounds_check" CHECK (((rounds >= 0) AND (rounds <= 3))),
	CONSTRAINT "notices_old_email_kind" CHECK (((old_email IS NULL) OR (kind = 'primary_email_changed'::uts.notice_kind))),
	CONSTRAINT "notices_delivery_shape" CHECK (
CASE delivery
    WHEN 'pending'::uts.notice_delivery THEN ((claim_id IS NULL) AND (claimed_at IS NULL) AND (delivered_at IS NULL) AND (failed_at IS NULL) AND (rounds < 3) AND (recipient_email IS NOT NULL))
    WHEN 'sending'::uts.notice_delivery THEN ((claim_id IS NOT NULL) AND (claimed_at IS NOT NULL) AND (delivered_at IS NULL) AND (failed_at IS NULL) AND (rounds >= 1) AND (recipient_email IS NOT NULL))
    WHEN 'delivered'::uts.notice_delivery THEN ((claim_id IS NULL) AND (claimed_at IS NULL) AND (delivered_at IS NOT NULL) AND (failed_at IS NULL) AND (recipient_email IS NULL) AND (old_email IS NULL))
    ELSE ((claim_id IS NULL) AND (claimed_at IS NULL) AND (delivered_at IS NULL) AND (failed_at IS NOT NULL) AND (recipient_email IS NULL) AND (old_email IS NULL))
END)
);
--> statement-breakpoint
CREATE TABLE "uts"."org_bot_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"created_by" "uts.account_id" NOT NULL,
	"name" text NOT NULL,
	"token_hash" "uts.sha256" NOT NULL,
	"last_four" text NOT NULL,
	"audience" "uts.audience" NOT NULL,
	"scope" "uts.scope" NOT NULL,
	"gate_pass_id" uuid,
	"gate_pass_action" "uts"."gated_action" DEFAULT 'bot_key_create'::uts.gated_action NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"status" "uts"."bot_key_status" DEFAULT 'active'::uts.bot_key_status NOT NULL,
	"flagged_at" timestamp with time zone,
	"kept_by" "uts.account_id",
	"kept_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" "uts.account_id",
	CONSTRAINT "org_bot_keys_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "org_bot_keys_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "org_bot_keys_name_check" CHECK (((length(name) >= 1) AND (length(name) <= 100))),
	CONSTRAINT "org_bot_keys_last_four_check" CHECK ((last_four ~ '^[A-Za-z0-9_-]{4}$'::text)),
	CONSTRAINT "org_bot_keys_gate_pass_action_check" CHECK ((gate_pass_action = 'bot_key_create'::uts.gated_action)),
	CONSTRAINT "org_bot_keys_gate_pass_shape" CHECK (((gate_pass_id IS NOT NULL) OR (flagged_at IS NOT NULL) OR (revoked_at IS NOT NULL))),
	CONSTRAINT "org_bot_keys_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '365 days'::interval)))),
	CONSTRAINT "org_bot_keys_status_shape" CHECK ((((kept_by IS NULL) = (kept_at IS NULL)) AND ((kept_at IS NULL) OR (flagged_at IS NOT NULL)) AND
CASE status
    WHEN 'active'::uts.bot_key_status THEN ((flagged_at IS NULL) AND (kept_at IS NULL) AND (revoked_at IS NULL))
    WHEN 'flagged'::uts.bot_key_status THEN ((flagged_at IS NOT NULL) AND (kept_at IS NULL) AND (revoked_at IS NULL))
    WHEN 'kept'::uts.bot_key_status THEN ((kept_at IS NOT NULL) AND (revoked_at IS NULL))
    ELSE (revoked_at IS NOT NULL)
END))
);
--> statement-breakpoint
CREATE TABLE "uts"."org_memberships" (
	"org_id" uuid NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"role" "uts"."org_role" NOT NULL,
	"status" "uts"."membership_status" DEFAULT 'active'::uts.membership_status NOT NULL,
	"removed_at" timestamp with time zone,
	"event_version" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_memberships_pkey" PRIMARY KEY("org_id","account_id"),
	CONSTRAINT "org_memberships_event_version_check" CHECK ((event_version >= 0)),
	CONSTRAINT "org_memberships_status_shape" CHECK (((status = 'removed'::uts.membership_status) = (removed_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."org_sso_policies" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"enforcement" "uts"."sso_enforcement" NOT NULL,
	"event_version" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_sso_policies_event_version_check" CHECK ((event_version >= 0))
);
--> statement-breakpoint
CREATE TABLE "uts"."passkey_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"credential_id" "bytea" NOT NULL,
	"public_key" "bytea" NOT NULL,
	"sign_count" bigint DEFAULT 0 NOT NULL,
	"aaguid" uuid,
	"transports" text[] DEFAULT '{}'::text[] NOT NULL,
	"backup_eligible" boolean NOT NULL,
	"backed_up" boolean NOT NULL,
	"rp_id" text NOT NULL,
	"name" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"user_handle" "bytea" NOT NULL,
	"gate_pass_id" uuid,
	"gate_pass_action" "uts"."gated_action" GENERATED ALWAYS AS ('passkey_add'::uts.gated_action) STORED NOT NULL,
	"denied_audited_at" timestamp with time zone,
	"imported_at" timestamp with time zone,
	CONSTRAINT "passkey_credentials_credential_id_key" UNIQUE("credential_id"),
	CONSTRAINT "passkey_credentials_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "passkey_credentials_credential_id_check" CHECK (((octet_length(credential_id) >= 16) AND (octet_length(credential_id) <= 1023))),
	CONSTRAINT "passkey_credentials_public_key_check" CHECK (((octet_length(public_key) >= 1) AND (octet_length(public_key) <= 2048))),
	CONSTRAINT "passkey_credentials_sign_count_check" CHECK ((sign_count >= 0)),
	CONSTRAINT "passkey_credentials_rp_id_check" CHECK (((length(rp_id) >= 1) AND (length(rp_id) <= 253))),
	CONSTRAINT "passkey_credentials_name_check" CHECK (((length(name) >= 1) AND (length(name) <= 100))),
	CONSTRAINT "passkey_credentials_backup_shape" CHECK ((backup_eligible OR (NOT backed_up))),
	CONSTRAINT "passkey_credentials_user_handle_check" CHECK (((octet_length(user_handle) >= 16) AND (octet_length(user_handle) <= 64))),
	CONSTRAINT "passkey_credentials_origin" CHECK (((gate_pass_id IS NULL) = (imported_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."pending_mailbox_moves" (
	"subject" "uts.account_id" PRIMARY KEY NOT NULL,
	"primary_email" "uts.email" NOT NULL,
	"source_version" bigint NOT NULL,
	CONSTRAINT "pending_mailbox_moves_source_version_check" CHECK (((source_version >= 0) AND (source_version <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
CREATE TABLE "uts"."personal_access_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"name" text NOT NULL,
	"token_hash" "uts.sha256" NOT NULL,
	"last_four" text NOT NULL,
	"audience" "uts.audience" NOT NULL,
	"scope" "uts.scope" NOT NULL,
	"org_id" uuid,
	"gate_pass_id" uuid NOT NULL,
	"gate_pass_action" "uts"."gated_action" GENERATED ALWAYS AS ('pat_create'::uts.gated_action) STORED NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_used_ip" "inet",
	"last_used_asn" integer,
	"last_used_country" "uts.country_code",
	"status" "uts"."credential_status" DEFAULT 'active'::uts.credential_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" "uts"."revoke_reason",
	CONSTRAINT "personal_access_tokens_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "personal_access_tokens_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "personal_access_tokens_name_check" CHECK (((length(name) >= 1) AND (length(name) <= 100))),
	CONSTRAINT "personal_access_tokens_last_four_check" CHECK ((last_four ~ '^[A-Za-z0-9_-]{4}$'::text)),
	CONSTRAINT "personal_access_tokens_last_used_asn_check" CHECK ((last_used_asn > 0)),
	CONSTRAINT "personal_access_tokens_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '365 days'::interval)))),
	CONSTRAINT "personal_access_tokens_status_shape" CHECK ((((status = 'active'::uts.credential_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.credential_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "uts"."preview_sessions" (
	"ticket_hash" "bytea" PRIMARY KEY NOT NULL,
	"credential_hash" "bytea" NOT NULL,
	"binding" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "preview_sessions_credential_hash_key" UNIQUE("credential_hash"),
	CONSTRAINT "preview_sessions_credential_hash_check" CHECK ((octet_length(credential_hash) = 32))
);
--> statement-breakpoint
CREATE TABLE "uts"."refresh_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"device_session_id" uuid NOT NULL,
	"client_id" "uts.client_id" NOT NULL,
	"client_class" "uts"."client_class" NOT NULL,
	"token_hash" "uts.sha256" NOT NULL,
	"dpop_jkt" "uts.sha256" NOT NULL,
	"allowed_scopes" "uts.scope_set" NOT NULL,
	"org_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."grant_status" DEFAULT 'active'::uts.grant_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" "uts"."revoke_reason",
	"denied_audited_at" timestamp with time zone,
	"parent_grant_id" uuid,
	"audit_environment" text,
	"widget_revision" bigint DEFAULT nextval('uts.refresh_grants_widget_revision_seq'::regclass),
	"selected_sso_connection" text,
	"selected_sso_organization" text,
	"selected_sso_activation" uuid,
	CONSTRAINT "refresh_grants_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "refresh_grants_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at +
CASE client_class
    WHEN 'desktop'::uts.client_class THEN '180 days'::interval
    ELSE '365 days'::interval
END)) AND (idle_expires_at <= expires_at) AND (idle_expires_at <= (last_used_at +
CASE client_class
    WHEN 'desktop'::uts.client_class THEN '30 days'::interval
    ELSE '60 days'::interval
END)))),
	CONSTRAINT "refresh_grants_status_shape" CHECK ((((status = 'active'::uts.grant_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.grant_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))),
	CONSTRAINT "refresh_grants_audit_environment_check" CHECK ((audit_environment = ANY (ARRAY['development'::text, 'staging'::text, 'production'::text]))),
	CONSTRAINT "refresh_grants_widget_shape" CHECK ((((parent_grant_id IS NULL) = (audit_environment IS NULL)) AND ((parent_grant_id IS NULL) OR ((parent_grant_id <> id) AND (client_class = 'mobile'::uts.client_class) AND ((allowed_scopes)::text[] = ARRAY['kilo-api:home-widget.use'::text]))))),
	CONSTRAINT "refresh_grants_selected_sso_shape" CHECK (((num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 3) OR ((org_id IS NOT NULL) AND (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 0))))
);
--> statement-breakpoint
CREATE TABLE "uts"."retired_sandbox_sessions" (
	"sandbox_session_id" text PRIMARY KEY NOT NULL,
	"authorization_id" text NOT NULL,
	"allocation_id" text NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retired_sandbox_sessions_sandbox_session_id_check" CHECK (((length(sandbox_session_id) >= 1) AND (length(sandbox_session_id) <= 256))),
	CONSTRAINT "retired_sandbox_sessions_authorization_id_check" CHECK (((length(authorization_id) >= 1) AND (length(authorization_id) <= 256))),
	CONSTRAINT "retired_sandbox_sessions_allocation_id_check" CHECK (((length(allocation_id) >= 1) AND (length(allocation_id) <= 256)))
);
--> statement-breakpoint
CREATE TABLE "uts"."revocations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "uts"."revocations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" "uts"."revocation_kind" NOT NULL,
	"subject_id" text NOT NULL,
	"revoked_before" timestamp with time zone,
	"revoked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"feed_expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "revocations_kind_subject_key" UNIQUE("kind","subject_id"),
	CONSTRAINT "revocations_subject_id_check" CHECK (((length(subject_id) >= 1) AND (length(subject_id) <= 255))),
	CONSTRAINT "revocations_kind_shape" CHECK (
CASE kind
    WHEN 'subject'::uts.revocation_kind THEN ((revoked_before IS NOT NULL) AND (revoked_before < feed_expires_at) AND (feed_expires_at >= (revoked_at + '00:10:00'::interval)))
    WHEN 'pat'::uts.revocation_kind THEN ((revoked_before IS NULL) AND (feed_expires_at = (revoked_at + '00:15:00'::interval)))
    ELSE ((revoked_before IS NULL) AND (feed_expires_at >= (revoked_at + '00:10:00'::interval)))
END)
);
--> statement-breakpoint
CREATE TABLE "uts"."runtime_delegation_pepper_generations" (
	"environment" text PRIMARY KEY NOT NULL,
	"generation" integer NOT NULL,
	CONSTRAINT "runtime_delegation_pepper_generations_environment_check" CHECK ((environment = ANY (ARRAY['production'::text, 'development'::text]))),
	CONSTRAINT "runtime_delegation_pepper_generations_generation_check" CHECK ((generation > 0))
);
--> statement-breakpoint
CREATE TABLE "uts"."runtime_delegation_revoked_keys" (
	"kid" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uts"."runtime_delegations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"environment" text NOT NULL,
	"account_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"org_id" uuid,
	"subject_scope" text NOT NULL,
	"subject_issued_at" timestamp with time zone NOT NULL,
	"subject_token_id" uuid NOT NULL,
	"subject_kid" text NOT NULL,
	"scope" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"pepper_generation" integer NOT NULL,
	"pepper_tag" "bytea" NOT NULL,
	CONSTRAINT "runtime_delegations_scope_check" CHECK ((scope = 'kilo-gateway:inference'::text)),
	CONSTRAINT "runtime_delegations_pepper_generation_check" CHECK ((pepper_generation > 0)),
	CONSTRAINT "runtime_delegations_pepper_tag_check" CHECK ((octet_length(pepper_tag) = 32)),
	CONSTRAINT "runtime_delegations_actor_check" CHECK ((actor = 'cloud-agent-next'::text))
);
--> statement-breakpoint
CREATE TABLE "uts"."runtime_handles" (
	"sandbox_grant_id" uuid PRIMARY KEY NOT NULL,
	"credential_hash" "bytea" NOT NULL,
	"binding" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "runtime_handles_credential_hash_key" UNIQUE("credential_hash"),
	CONSTRAINT "runtime_handles_credential_hash_check" CHECK ((octet_length(credential_hash) = 32))
);
--> statement-breakpoint
CREATE TABLE "uts"."sandbox_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"sandbox_session_id" text NOT NULL,
	"allowed_scopes" "uts.scope_set" NOT NULL,
	"org_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."sandbox_grant_status" DEFAULT 'active'::uts.sandbox_grant_status NOT NULL,
	"ended_at" timestamp with time zone,
	"authorization_id" text NOT NULL,
	"allocation_id" text NOT NULL,
	CONSTRAINT "sandbox_grants_sandbox_session_id_key" UNIQUE("sandbox_session_id"),
	CONSTRAINT "sandbox_grants_sandbox_session_id_check" CHECK (((length(sandbox_session_id) >= 1) AND (length(sandbox_session_id) <= 256))),
	CONSTRAINT "sandbox_grants_lifetime" CHECK ((expires_at > created_at)),
	CONSTRAINT "sandbox_grants_status_shape" CHECK (((status = 'ended'::uts.sandbox_grant_status) = (ended_at IS NOT NULL))),
	CONSTRAINT "sandbox_grants_authorization_id_check" CHECK (((length(authorization_id) >= 1) AND (length(authorization_id) <= 256))),
	CONSTRAINT "sandbox_grants_allocation_id_check" CHECK (((length(allocation_id) >= 1) AND (length(allocation_id) <= 256)))
);
--> statement-breakpoint
CREATE TABLE "uts"."session_ingest_runtime_parents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"environment" text NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"org_id" uuid,
	"root_session_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "session_ingest_runtime_parents_kind_check" CHECK ((kind = ANY (ARRAY['worktree_runtime'::text, 'bot_lease'::text, 'runtime_delegation'::text]))),
	CONSTRAINT "session_ingest_runtime_parents_environment_check" CHECK ((environment = ANY (ARRAY['production'::text, 'staging'::text, 'development'::text]))),
	CONSTRAINT "session_ingest_runtime_parents_root_session_id_check" CHECK ((root_session_id ~ '^ses_[A-Za-z0-9]{26}$'::text)),
	CONSTRAINT "session_ingest_runtime_parents_lifetime" CHECK ((expires_at > created_at))
);
--> statement-breakpoint
CREATE TABLE "uts"."sign_in_flows" (
	"state_hash" "uts.sha256" PRIMARY KEY NOT NULL,
	"provider" "uts"."sign_in_provider" NOT NULL,
	"binder_hash" "uts.sha256" NOT NULL,
	"intent" "uts"."sign_in_intent" NOT NULL,
	"link_session_id" uuid,
	"gate_pass_id" uuid,
	"sso_connection_id" uuid,
	"return_to" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."code_status" DEFAULT 'issued'::uts.code_status NOT NULL,
	"consumed_at" timestamp with time zone,
	"selected_sso_activation" uuid,
	CONSTRAINT "sign_in_flows_provider_check" CHECK ((provider <> 'email'::uts.sign_in_provider)),
	CONSTRAINT "sign_in_flows_return_to_check" CHECK (((length(return_to) <= 4096) AND (return_to ~ '^/([^/\\]|$)'::text))),
	CONSTRAINT "sign_in_flows_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:10:00'::interval)))),
	CONSTRAINT "sign_in_flows_intent_shape" CHECK ((((intent = 'link'::uts.sign_in_intent) = (link_session_id IS NOT NULL)) AND ((link_session_id IS NULL) = (gate_pass_id IS NULL)))),
	CONSTRAINT "sign_in_flows_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (sso_connection_id IS NOT NULL))),
	CONSTRAINT "sign_in_flows_status_shape" CHECK (((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."sign_in_methods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"provider" "uts"."sign_in_provider" NOT NULL,
	"provider_subject" text NOT NULL,
	"verified_email" "uts.email",
	"sso_connection_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"gate_pass_id" uuid,
	"gate_pass_action" "uts"."gated_action" GENERATED ALWAYS AS ('method_add'::uts.gated_action) STORED NOT NULL,
	"legacy_credential_ref" "uts.sha256",
	CONSTRAINT "sign_in_methods_provider_subject_key" UNIQUE("provider","provider_subject"),
	CONSTRAINT "sign_in_methods_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "sign_in_methods_provider_subject_check" CHECK (((length(provider_subject) >= 1) AND (length(provider_subject) <= 512))),
	CONSTRAINT "sign_in_methods_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (sso_connection_id IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."sign_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"session_kind" "uts"."sign_in_session_kind" NOT NULL,
	"browser_session_id" uuid,
	"device_session_id" uuid,
	"signed_in_at" timestamp with time zone DEFAULT now() NOT NULL,
	"amr" "uts"."auth_method"[] NOT NULL,
	"device_label" text,
	"platform" text,
	"client_ip" "inet",
	"asn" integer,
	"country" "uts.country_code",
	"city" text,
	"new_device" boolean NOT NULL,
	"new_network" boolean NOT NULL,
	"notice_id" uuid,
	CONSTRAINT "sign_ins_amr_check" CHECK ((((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "sign_ins_device_label_check" CHECK (((length(device_label) >= 1) AND (length(device_label) <= 128))),
	CONSTRAINT "sign_ins_platform_check" CHECK (((length(platform) >= 1) AND (length(platform) <= 64))),
	CONSTRAINT "sign_ins_asn_check" CHECK ((asn > 0)),
	CONSTRAINT "sign_ins_city_check" CHECK ((length(city) <= 128)),
	CONSTRAINT "sign_ins_session_shape" CHECK (
CASE session_kind
    WHEN 'browser'::uts.sign_in_session_kind THEN (device_session_id IS NULL)
    ELSE (browser_session_id IS NULL)
END),
	CONSTRAINT "sign_ins_notice_shape" CHECK (((notice_id IS NULL) OR (new_device AND new_network)))
);
--> statement-breakpoint
CREATE TABLE "uts"."sso_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"workos_connection_id" text NOT NULL,
	"status" "uts"."sso_connection_status" DEFAULT 'active'::uts.sso_connection_status NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workos_organization_id" text,
	"selected_sso_activation" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "sso_connections_workos_connection_id_key" UNIQUE("workos_connection_id"),
	CONSTRAINT "sso_connections_workos_connection_id_check" CHECK (((length(workos_connection_id) >= 1) AND (length(workos_connection_id) <= 255))),
	CONSTRAINT "sso_connections_workos_organization_id_check" CHECK (((length(workos_organization_id) >= 1) AND (length(workos_organization_id) <= 255)))
);
--> statement-breakpoint
CREATE TABLE "uts"."sso_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"status" "uts"."sso_domain_status" DEFAULT 'pending'::uts.sso_domain_status NOT NULL,
	"dns_challenge_hash" "uts.sha256",
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"verified_at" timestamp with time zone,
	CONSTRAINT "sso_domains_org_domain_key" UNIQUE("org_id","domain"),
	CONSTRAINT "sso_domains_status_shape" CHECK (((status = 'verified'::uts.sso_domain_status) = (verified_at IS NOT NULL))),
	CONSTRAINT "sso_domains_challenge_shape" CHECK (((status = 'verified'::uts.sso_domain_status) OR (dns_challenge_hash IS NOT NULL))),
	CONSTRAINT "sso_domains_domain_check" CHECK (((domain = lower(domain)) AND (length(domain) <= 253) AND (domain ~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$'::text)))
);
--> statement-breakpoint
CREATE TABLE "uts"."step_ups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"browser_session_id" uuid,
	"device_session_id" uuid,
	"purpose" "uts"."step_up_purpose" NOT NULL,
	"passkey_credential_id" uuid NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"sso_auth_time" timestamp with time zone,
	"client_ip" "inet",
	CONSTRAINT "step_ups_one_session" CHECK ((num_nonnulls(browser_session_id, device_session_id) = 1)),
	CONSTRAINT "step_ups_lifetime" CHECK (((expires_at > completed_at) AND (expires_at <= (completed_at + '00:10:00'::interval)))),
	CONSTRAINT "step_ups_purpose_shape" CHECK (
CASE purpose
    WHEN 'admin'::uts.step_up_purpose THEN ((browser_session_id IS NOT NULL) AND (client_ip IS NOT NULL) AND (sso_auth_time IS NOT NULL) AND (sso_auth_time > (completed_at - '12:00:00'::interval)) AND (sso_auth_time <= completed_at))
    ELSE ((sso_auth_time IS NULL) AND (client_ip IS NULL))
END)
);
--> statement-breakpoint
CREATE TABLE "uts"."subject_operations" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"operation" "uts"."subject_operation" NOT NULL,
	"target" text NOT NULL,
	"source_version" bigint NOT NULL,
	"feed_entries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"credential_target_ref" "uts.sha256",
	"credential_recovery_required" boolean DEFAULT false NOT NULL,
	CONSTRAINT "subject_operations_target_check" CHECK (((length(target) >= 1) AND (length(target) <= 255))),
	CONSTRAINT "subject_operations_source_version_check" CHECK (((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))),
	CONSTRAINT "subject_operations_feed_entries_check" CHECK ((jsonb_typeof(feed_entries) = 'array'::text)),
	CONSTRAINT "subject_operations_retention" CHECK ((expires_at = (created_at + '7 days'::interval)))
);
--> statement-breakpoint
CREATE TABLE "uts"."subject_tombstones" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "uts"."subject_tombstones_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"subject" text NOT NULL,
	"operation" "uts"."subject_operation" NOT NULL,
	"reason" text,
	"source_version" bigint NOT NULL,
	"operation_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subject_tombstones_operation_key" UNIQUE("operation_id"),
	CONSTRAINT "subject_tombstones_subject_check" CHECK (((length(subject) >= 1) AND (length(subject) <= 255))),
	CONSTRAINT "subject_tombstones_reason_check" CHECK ((reason ~ '^[a-z_]{1,64}$'::text)),
	CONSTRAINT "subject_tombstones_source_version_check" CHECK (((source_version >= 0) AND (source_version <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
CREATE TABLE "uts"."third_party_clients" (
	"client_id" "uts.client_id" PRIMARY KEY NOT NULL,
	"client_name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"document" jsonb NOT NULL,
	"etag" text,
	"fetched_at" timestamp with time zone NOT NULL,
	"cache_expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."client_status" DEFAULT 'active'::uts.client_status NOT NULL,
	CONSTRAINT "third_party_clients_client_id_check" CHECK (((client_id)::text ~ '^https://[^/?#]+/[^?#]+$'::text)),
	CONSTRAINT "third_party_clients_client_name_check" CHECK (((length(client_name) >= 1) AND (length(client_name) <= 200))),
	CONSTRAINT "third_party_clients_redirect_uris_check" CHECK ((((cardinality(redirect_uris) >= 1) AND (cardinality(redirect_uris) <= 32)) AND (array_position(redirect_uris, NULL::text) IS NULL))),
	CONSTRAINT "third_party_clients_document_check" CHECK (((jsonb_typeof(document) = 'object'::text) AND (octet_length((document)::text) <= 16384))),
	CONSTRAINT "third_party_clients_etag_check" CHECK ((length(etag) <= 256)),
	CONSTRAINT "third_party_clients_cache_window" CHECK ((cache_expires_at >= fetched_at))
);
--> statement-breakpoint
CREATE TABLE "uts"."third_party_consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"client_id" "uts.client_id" NOT NULL,
	"org_id" uuid,
	"scopes" "uts.scope_set" NOT NULL,
	"gate_pass_id" uuid NOT NULL,
	"gate_pass_action" "uts"."gated_action" GENERATED ALWAYS AS ('third_party_approve'::uts.gated_action) STORED NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" "uts"."credential_status" DEFAULT 'active'::uts.credential_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"selected_sso_activation" uuid,
	CONSTRAINT "third_party_consents_gate_pass_key" UNIQUE("gate_pass_id"),
	CONSTRAINT "third_party_consents_status_shape" CHECK (((status = 'revoked'::uts.credential_status) = (revoked_at IS NOT NULL))),
	CONSTRAINT "third_party_consent_selected_sso_shape" CHECK (CASE
    WHEN ('kilo-mcp:cloud-agent.pending-interactions.read'::text = ANY ((scopes)::text[])) THEN ((org_id IS NOT NULL) AND (selected_sso_activation IS NOT NULL) AND ((scopes)::text[] = ARRAY['kilo-mcp:cloud-agent.pending-interactions.read'::text]))
    ELSE (selected_sso_activation IS NULL)
END)
);
--> statement-breakpoint
CREATE TABLE "uts"."third_party_grant_families" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"client_id" "uts.client_id" NOT NULL,
	"consent_id" uuid NOT NULL,
	"scopes" "uts.scope_set" NOT NULL,
	"org_id" uuid,
	"auth_time" timestamp with time zone NOT NULL,
	"amr" "uts"."auth_method"[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."grant_status" DEFAULT 'active'::uts.grant_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" "uts"."revoke_reason",
	"denied_audited_at" timestamp with time zone,
	"selected_sso_browser_session_id" uuid,
	"selected_sso_connection" text,
	"selected_sso_organization" text,
	CONSTRAINT "third_party_grant_families_amr_check" CHECK ((((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))),
	CONSTRAINT "third_party_grant_families_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '90 days'::interval)))),
	CONSTRAINT "third_party_grant_families_status_shape" CHECK ((((status = 'active'::uts.grant_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.grant_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))),
	CONSTRAINT "third_party_selected_sso_shape" CHECK (((num_nulls(selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization) = 3) OR ((org_id IS NOT NULL) AND (num_nulls(selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization) = 0))))
);
--> statement-breakpoint
CREATE TABLE "uts"."third_party_refresh_tokens" (
	"family_id" uuid PRIMARY KEY NOT NULL,
	"token_hash" "uts.sha256" NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "third_party_refresh_tokens_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "third_party_refresh_tokens_lifetime" CHECK (((idle_expires_at > issued_at) AND (idle_expires_at <= (issued_at + '30 days'::interval))))
);
--> statement-breakpoint
CREATE TABLE "uts"."third_party_rotated_tokens" (
	"token_key" uuid PRIMARY KEY NOT NULL,
	"family_id" uuid NOT NULL,
	"family_expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uts"."tickets" (
	"ticket_hash" "uts.sha256" PRIMARY KEY NOT NULL,
	"purpose" "uts"."ticket_purpose" NOT NULL,
	"audience" "uts.audience" NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"resource" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."code_status" DEFAULT 'issued'::uts.code_status NOT NULL,
	"consumed_at" timestamp with time zone,
	"grant_id" uuid,
	"client_id" "uts.client_id" NOT NULL,
	"org_id" uuid,
	"denied_audited_at" timestamp with time zone,
	"web_session_id" uuid,
	CONSTRAINT "tickets_resource_check" CHECK (((length(resource) >= 1) AND (length(resource) <= 256))),
	CONSTRAINT "tickets_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:01:00'::interval)))),
	CONSTRAINT "tickets_status_shape" CHECK (((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL))),
	CONSTRAINT "tickets_source_shape" CHECK ((num_nonnulls(grant_id, web_session_id) = 1))
);
--> statement-breakpoint
CREATE TABLE "uts"."unconfirmed_mailbox_receipts" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"subject" "uts.account_id" NOT NULL,
	"effect_digest" "uts.sha256" NOT NULL,
	"outcome" text NOT NULL,
	"mailbox_action" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "unconfirmed_mailbox_receipts_outcome_check" CHECK ((outcome = ANY (ARRAY['applied'::text, 'already_applied'::text, 'no_subject'::text, 'refused'::text]))),
	CONSTRAINT "unconfirmed_mailbox_receipts_mailbox_action_check" CHECK ((mailbox_action = ANY (ARRAY['confirm_with_existing_method'::text, 'assisted_recovery'::text])))
);
--> statement-breakpoint
CREATE TABLE "uts"."web_authority_readiness" (
	"environment" text PRIMARY KEY NOT NULL,
	"fresh_until" timestamp with time zone NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "web_authority_readiness_environment_check" CHECK ((environment = ANY (ARRAY['development'::text, 'staging'::text, 'production'::text]))),
	CONSTRAINT "web_authority_readiness_generation_check" CHECK (((generation >= 0) AND (generation <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
CREATE TABLE "uts"."web_organization_authority_domains" (
	"domain" text PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uts"."web_organization_authority_holds" (
	"intent_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"predecessor_version" bigint NOT NULL,
	"operation_id" uuid NOT NULL,
	"effect" jsonb,
	"batch_digest" "uts.sha256" NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "web_organization_authority_holds_operation_id_key" UNIQUE("operation_id"),
	CONSTRAINT "web_organization_authority_holds_predecessor_version_check" CHECK (((predecessor_version >= 0) AND (predecessor_version <= '9007199254740990'::bigint))),
	CONSTRAINT "web_organization_authority_holds_state_check" CHECK ((state = ANY (ARRAY['prepared'::text, 'committed'::text, 'aborted'::text]))),
	CONSTRAINT "web_organization_authority_holds_check" CHECK (((state = 'prepared'::text) = (effect IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."webauthn_challenges" (
	"challenge_hash" "uts.sha256" PRIMARY KEY NOT NULL,
	"ceremony" "uts"."webauthn_ceremony" NOT NULL,
	"rp_id" text NOT NULL,
	"account_id" "uts.account_id",
	"browser_session_id" uuid,
	"user_handle" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "uts"."code_status" DEFAULT 'issued'::uts.code_status NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "webauthn_challenges_rp_id_check" CHECK (((length(rp_id) >= 1) AND (length(rp_id) <= 253))),
	CONSTRAINT "webauthn_challenges_user_handle_check" CHECK (((octet_length(user_handle) >= 16) AND (octet_length(user_handle) <= 64))),
	CONSTRAINT "webauthn_challenges_lifetime" CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:05:00'::interval)))),
	CONSTRAINT "webauthn_challenges_ceremony_shape" CHECK (
CASE ceremony
    WHEN 'sign_in'::uts.webauthn_ceremony THEN ((account_id IS NULL) AND (browser_session_id IS NULL) AND (user_handle IS NULL))
    WHEN 'registration'::uts.webauthn_ceremony THEN ((account_id IS NOT NULL) AND (browser_session_id IS NOT NULL) AND (user_handle IS NOT NULL))
    ELSE ((account_id IS NOT NULL) AND (browser_session_id IS NOT NULL) AND (user_handle IS NULL))
END),
	CONSTRAINT "webauthn_challenges_status_shape" CHECK (((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "uts"."work_sources" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"kind" text NOT NULL,
	"audience" text NOT NULL,
	"target" text NOT NULL,
	"principal" text NOT NULL,
	"sso_connection_id" text,
	"sso_organization_id" text,
	"parent_grant_id" uuid,
	"derivation_scope" text,
	CONSTRAINT "work_sources_parent_grant_id_target_derivation_scope_key" UNIQUE("parent_grant_id","target","derivation_scope"),
	CONSTRAINT "work_sources_environment_check" CHECK ((environment = ANY (ARRAY['production'::text, 'staging'::text, 'development'::text]))),
	CONSTRAINT "work_sources_kind_check" CHECK ((kind = ANY (ARRAY['run'::text, 'installation'::text, 'sandbox'::text, 'root'::text]))),
	CONSTRAINT "work_sources_audience_check" CHECK ((audience ~ '^[a-z][a-z0-9-]{0,62}$'::text)),
	CONSTRAINT "work_sources_target_check" CHECK ((((char_length(target) >= 1) AND (char_length(target) <= 512)) AND (target !~ '[[:space:][:cntrl:]]'::text))),
	CONSTRAINT "work_sources_principal_check" CHECK ((principal = ANY (ARRAY['session'::text, 'security_actor'::text, 'webhook_bot'::text]))),
	CONSTRAINT "work_sources_check" CHECK (((parent_grant_id IS NULL) = (derivation_scope IS NULL))),
	CONSTRAINT "work_sources_check1" CHECK (((parent_grant_id IS NULL) OR ((kind <> 'root'::text) AND (parent_grant_id <> grant_id))))
);
--> statement-breakpoint
CREATE TABLE "uts"."workflow_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"purpose" text NOT NULL,
	"requesting_workload" text NOT NULL,
	"client_id" text NOT NULL,
	"allowed_scopes" "uts.scope_set" NOT NULL,
	"org_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" "uts"."grant_status" DEFAULT 'active'::uts.grant_status NOT NULL,
	"revoked_at" timestamp with time zone,
	"source_bound" boolean DEFAULT false NOT NULL,
	CONSTRAINT "workflow_grants_purpose_check" CHECK ((purpose ~ '^[a-z][a-z0-9-]{0,62}$'::text)),
	CONSTRAINT "workflow_grants_requesting_workload_check" CHECK ((requesting_workload ~ '^[a-z][a-z0-9-]{0,62}$'::text)),
	CONSTRAINT "workflow_grants_client_id_check" CHECK ((client_id = 'kilo-web'::text)),
	CONSTRAINT "workflow_grants_status_shape" CHECK ((((status = 'active'::uts.grant_status) AND (revoked_at IS NULL)) OR ((status = 'revoked'::uts.grant_status) AND (revoked_at IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "uts"."workspace_sidebar_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"authorization_id" uuid NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"browser_session_id" uuid NOT NULL,
	"org_id" uuid,
	"subject_issued_at" timestamp with time zone NOT NULL,
	"subject_kid" text NOT NULL,
	"parent_binding" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "workspace_sidebar_grants_authorization_id_key" UNIQUE("authorization_id")
);
--> statement-breakpoint
CREATE TABLE "uts"."worktree_runtime_grant_revocations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"binding" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uts"."worktree_runtime_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" "uts.account_id" NOT NULL,
	"browser_session_id" uuid NOT NULL,
	"org_id" uuid,
	"subject_issued_at" timestamp with time zone NOT NULL,
	"subject_kid" text NOT NULL,
	"destination" jsonb NOT NULL,
	"binding" jsonb NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "uts"."account_user_code_failures" ADD CONSTRAINT "account_user_code_failures_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."app_account_events" ADD CONSTRAINT "app_account_events_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."authority_hold_effects" ADD CONSTRAINT "authority_hold_effects_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "uts"."authority_holds"("intent_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" ADD CONSTRAINT "authorization_codes_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" ADD CONSTRAINT "authorization_codes_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."authorization_codes" ADD CONSTRAINT "authorization_codes_consent_id_fkey" FOREIGN KEY ("consent_id") REFERENCES "uts"."third_party_consents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."bot_runtime_delegations" ADD CONSTRAINT "bot_runtime_delegations_work_grant_id_fkey" FOREIGN KEY ("work_grant_id") REFERENCES "uts"."work_sources"("grant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."browser_sessions" ADD CONSTRAINT "browser_sessions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."ci_trust_policies" ADD CONSTRAINT "ci_trust_policies_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."ci_trust_policies" ADD CONSTRAINT "ci_trust_policies_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","account_id","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."code_attestations" ADD CONSTRAINT "code_attestations_code_hash_fkey" FOREIGN KEY ("code_hash") REFERENCES "uts"."authorization_codes"("code_hash") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD CONSTRAINT "device_codes_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD CONSTRAINT "device_codes_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","account_id","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."device_sessions" ADD CONSTRAINT "device_sessions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."discord_run_stream_tickets" ADD CONSTRAINT "discord_run_stream_tickets_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "uts"."discord_run_streams"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."discord_run_streams" ADD CONSTRAINT "discord_run_streams_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "uts"."bot_runtime_delegations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."email_codes" ADD CONSTRAINT "email_codes_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."gate_passes" ADD CONSTRAINT "gate_passes_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."gate_passes" ADD CONSTRAINT "gate_passes_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."gate_passes" ADD CONSTRAINT "gate_passes_device_session_id_fkey" FOREIGN KEY ("device_session_id") REFERENCES "uts"."device_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."guided_mailbox_import_proofs" ADD CONSTRAINT "guided_mailbox_import_proofs_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."guided_resume_grants" ADD CONSTRAINT "guided_resume_grants_flow_id_fkey" FOREIGN KEY ("flow_id") REFERENCES "uts"."guided_signin_continuations"("flow_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."guided_resume_grants" ADD CONSTRAINT "guided_resume_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."known_devices" ADD CONSTRAINT "known_devices_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."known_networks" ADD CONSTRAINT "known_networks_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."notice_attempts" ADD CONSTRAINT "notice_attempts_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "uts"."notices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."notices" ADD CONSTRAINT "notices_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."org_memberships" ADD CONSTRAINT "org_memberships_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."passkey_credentials" ADD CONSTRAINT "passkey_credentials_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."passkey_credentials" ADD CONSTRAINT "passkey_credentials_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","account_id","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","account_id","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."preview_sessions" ADD CONSTRAINT "preview_sessions_ticket_hash_fkey" FOREIGN KEY ("ticket_hash") REFERENCES "uts"."tickets"("ticket_hash") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."refresh_grants" ADD CONSTRAINT "refresh_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."refresh_grants" ADD CONSTRAINT "refresh_grants_device_session_id_fkey" FOREIGN KEY ("device_session_id") REFERENCES "uts"."device_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."refresh_grants" ADD CONSTRAINT "refresh_grants_parent_grant_id_fkey" FOREIGN KEY ("parent_grant_id") REFERENCES "uts"."refresh_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."runtime_delegations" ADD CONSTRAINT "runtime_delegations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."runtime_delegations" ADD CONSTRAINT "runtime_delegations_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "uts"."refresh_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."runtime_handles" ADD CONSTRAINT "runtime_handles_sandbox_grant_id_fkey" FOREIGN KEY ("sandbox_grant_id") REFERENCES "uts"."sandbox_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sandbox_grants" ADD CONSTRAINT "sandbox_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."session_ingest_runtime_parents" ADD CONSTRAINT "session_ingest_runtime_parents_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_link_session_id_fkey" FOREIGN KEY ("link_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_gate_pass_id_fkey" FOREIGN KEY ("gate_pass_id") REFERENCES "uts"."gate_passes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_sso_connection_id_fkey" FOREIGN KEY ("sso_connection_id") REFERENCES "uts"."sso_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_sso_connection_id_fkey" FOREIGN KEY ("sso_connection_id") REFERENCES "uts"."sso_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","account_id","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_ins" ADD CONSTRAINT "sign_ins_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_ins" ADD CONSTRAINT "sign_ins_device_session_id_fkey" FOREIGN KEY ("device_session_id") REFERENCES "uts"."device_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_ins" ADD CONSTRAINT "sign_ins_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "uts"."notices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."sign_ins" ADD CONSTRAINT "sign_ins_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."step_ups" ADD CONSTRAINT "step_ups_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."step_ups" ADD CONSTRAINT "step_ups_device_session_id_fkey" FOREIGN KEY ("device_session_id") REFERENCES "uts"."device_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."step_ups" ADD CONSTRAINT "step_ups_passkey_credential_id_fkey" FOREIGN KEY ("passkey_credential_id") REFERENCES "uts"."passkey_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."step_ups" ADD CONSTRAINT "step_ups_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_consents" ADD CONSTRAINT "third_party_consents_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_consents" ADD CONSTRAINT "third_party_consents_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "uts"."third_party_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_consents" ADD CONSTRAINT "third_party_consents_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","account_id","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_grant_families" ADD CONSTRAINT "third_party_grant_families_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_grant_families" ADD CONSTRAINT "third_party_grant_families_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "uts"."third_party_clients"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_grant_families" ADD CONSTRAINT "third_party_grant_families_consent_id_fkey" FOREIGN KEY ("consent_id") REFERENCES "uts"."third_party_consents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."third_party_refresh_tokens" ADD CONSTRAINT "third_party_refresh_tokens_family_id_fkey" FOREIGN KEY ("family_id") REFERENCES "uts"."third_party_grant_families"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."tickets" ADD CONSTRAINT "tickets_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."web_organization_authority_domains" ADD CONSTRAINT "web_organization_authority_domains_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "uts"."web_organization_authority_holds"("intent_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."webauthn_challenges" ADD CONSTRAINT "webauthn_challenges_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."webauthn_challenges" ADD CONSTRAINT "webauthn_challenges_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."work_sources" ADD CONSTRAINT "work_sources_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "uts"."workflow_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."work_sources" ADD CONSTRAINT "work_sources_parent_grant_id_fkey" FOREIGN KEY ("parent_grant_id") REFERENCES "uts"."work_sources"("grant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."workflow_grants" ADD CONSTRAINT "workflow_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."workspace_sidebar_grants" ADD CONSTRAINT "workspace_sidebar_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."workspace_sidebar_grants" ADD CONSTRAINT "workspace_sidebar_grants_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."worktree_runtime_grants" ADD CONSTRAINT "worktree_runtime_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "uts"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uts"."worktree_runtime_grants" ADD CONSTRAINT "worktree_runtime_grants_browser_session_id_fkey" FOREIGN KEY ("browser_session_id") REFERENCES "uts"."browser_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "absent_membership_receipts_subject_idx" ON "uts"."absent_membership_receipts" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "account_user_code_failures_window_idx" ON "uts"."account_user_code_failures" USING btree ("window_started_at");--> statement-breakpoint
CREATE INDEX "accounts_primary_email_idx" ON "uts"."accounts" USING btree ("primary_email");--> statement-breakpoint
CREATE INDEX "app_account_events_order_idx" ON "uts"."app_account_events" USING btree ("occurred_at","event_id");--> statement-breakpoint
CREATE INDEX "app_attest_keys_last_used_idx" ON "uts"."app_attest_keys" USING btree ("last_used_at");--> statement-breakpoint
CREATE INDEX "authority_holds_committed_versions_idx" ON "uts"."authority_holds" USING btree ("subject","last_version" DESC NULLS FIRST) WHERE (state = 'committed'::text);--> statement-breakpoint
CREATE UNIQUE INDEX "authority_holds_pending_subject_key" ON "uts"."authority_holds" USING btree ("subject") WHERE (state = 'prepared'::text);--> statement-breakpoint
CREATE INDEX "authorization_codes_browser_session_idx" ON "uts"."authorization_codes" USING btree ("browser_session_id") WHERE (browser_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "authorization_codes_consent_idx" ON "uts"."authorization_codes" USING btree ("consent_id") WHERE (consent_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "authorization_codes_expires_idx" ON "uts"."authorization_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "authorization_codes_issued_account_idx" ON "uts"."authorization_codes" USING btree ("account_id") WHERE (status = 'issued'::uts.code_status);--> statement-breakpoint
CREATE INDEX "bot_runtime_delegations_deadline_idx" ON "uts"."bot_runtime_delegations" USING btree ("deadline");--> statement-breakpoint
CREATE INDEX "bot_runtime_delegations_work_grant_idx" ON "uts"."bot_runtime_delegations" USING btree ("work_grant_id");--> statement-breakpoint
CREATE INDEX "bot_runtime_stops_expires_idx" ON "uts"."bot_runtime_stops" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "browser_sessions_account_idx" ON "uts"."browser_sessions" USING btree ("account_id") WHERE (status = 'active'::uts.session_status);--> statement-breakpoint
CREATE INDEX "browser_sessions_cleanup_idx" ON "uts"."browser_sessions" USING btree (GREATEST(LEAST(idle_expires_at, expires_at, COALESCE(revoked_at, 'infinity'::timestamp with time zone)), COALESCE(cleanup_kept_at, '-infinity'::timestamp with time zone)));--> statement-breakpoint
CREATE INDEX "ci_trust_policies_account_idx" ON "uts"."ci_trust_policies" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "ci_trust_policies_repository_idx" ON "uts"."ci_trust_policies" USING btree ("repository_id") WHERE (status = 'active'::uts.credential_status);--> statement-breakpoint
CREATE INDEX "device_codes_approved_account_idx" ON "uts"."device_codes" USING btree ("account_id") WHERE (status = 'approved'::uts.device_code_status);--> statement-breakpoint
CREATE INDEX "device_codes_expires_idx" ON "uts"."device_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "device_codes_pending_writer_idx" ON "uts"."device_codes" USING btree ("anonymous_writer") WHERE (status = 'pending'::uts.device_code_status);--> statement-breakpoint
CREATE INDEX "device_sessions_account_idx" ON "uts"."device_sessions" USING btree ("account_id") WHERE (status = 'active'::uts.session_status);--> statement-breakpoint
CREATE INDEX "discord_run_stream_ticket_run_idx" ON "uts"."discord_run_stream_tickets" USING btree ("run_id","expires_at");--> statement-breakpoint
CREATE INDEX "dpop_proofs_expires_idx" ON "uts"."dpop_proofs" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "email_code_limits_day_idx" ON "uts"."email_code_limits" USING btree ("day_started_at");--> statement-breakpoint
CREATE INDEX "email_codes_expires_idx" ON "uts"."email_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "email_codes_lookup_idx" ON "uts"."email_codes" USING btree ("email_hash","purpose","created_at") WHERE (status = 'pending'::uts.email_code_status);--> statement-breakpoint
CREATE INDEX "gate_passes_account_idx" ON "uts"."gate_passes" USING btree ("account_id","passed_at");--> statement-breakpoint
CREATE INDEX "gate_passes_browser_session_idx" ON "uts"."gate_passes" USING btree ("browser_session_id") WHERE (browser_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "guided_provider_attempts_expiry_idx" ON "uts"."guided_provider_attempts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "guided_resume_grants_account_idx" ON "uts"."guided_resume_grants" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "guided_resume_grants_flow_idx" ON "uts"."guided_resume_grants" USING btree ("flow_id");--> statement-breakpoint
CREATE INDEX "guided_signin_continuations_expiry_idx" ON "uts"."guided_signin_continuations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "known_devices_last_seen_idx" ON "uts"."known_devices" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "known_networks_last_seen_idx" ON "uts"."known_networks" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "network_email_code_failures_window_idx" ON "uts"."network_email_code_failures" USING btree ("window_started_at");--> statement-breakpoint
CREATE INDEX "network_user_code_failures_window_idx" ON "uts"."network_user_code_failures" USING btree ("window_started_at");--> statement-breakpoint
CREATE INDEX "notices_account_idx" ON "uts"."notices" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "notices_due_idx" ON "uts"."notices" USING btree ("next_attempt_at") WHERE (delivery = 'pending'::uts.notice_delivery);--> statement-breakpoint
CREATE INDEX "notices_finished_idx" ON "uts"."notices" USING btree ("created_at") WHERE (delivery = ANY (ARRAY['delivered'::uts.notice_delivery, 'failed'::uts.notice_delivery]));--> statement-breakpoint
CREATE INDEX "notices_sending_idx" ON "uts"."notices" USING btree ("claimed_at") WHERE (delivery = 'sending'::uts.notice_delivery);--> statement-breakpoint
CREATE INDEX "org_bot_keys_active_creator_idx" ON "uts"."org_bot_keys" USING btree ("created_by") WHERE (status = 'active'::uts.bot_key_status);--> statement-breakpoint
CREATE INDEX "org_bot_keys_creator_idx" ON "uts"."org_bot_keys" USING btree ("org_id","created_by") WHERE (status = ANY (ARRAY['active'::uts.bot_key_status, 'kept'::uts.bot_key_status]));--> statement-breakpoint
CREATE INDEX "org_bot_keys_org_created_idx" ON "uts"."org_bot_keys" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "org_memberships_account_idx" ON "uts"."org_memberships" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "passkey_credentials_account_idx" ON "uts"."passkey_credentials" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "pending_mailbox_moves_email_idx" ON "uts"."pending_mailbox_moves" USING btree ("primary_email");--> statement-breakpoint
CREATE INDEX "personal_access_tokens_account_created_idx" ON "uts"."personal_access_tokens" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "refresh_grants_account_idx" ON "uts"."refresh_grants" USING btree ("account_id") WHERE (status = 'active'::uts.grant_status);--> statement-breakpoint
CREATE INDEX "refresh_grants_device_session_idx" ON "uts"."refresh_grants" USING btree ("device_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_grants_live_widget_key" ON "uts"."refresh_grants" USING btree ("parent_grant_id") WHERE ((parent_grant_id IS NOT NULL) AND (status = 'active'::uts.grant_status));--> statement-breakpoint
CREATE INDEX "refresh_grants_org_idx" ON "uts"."refresh_grants" USING btree ("org_id","account_id") WHERE ((org_id IS NOT NULL) AND (status = 'active'::uts.grant_status));--> statement-breakpoint
CREATE INDEX "refresh_grants_parent_created_idx" ON "uts"."refresh_grants" USING btree ("parent_grant_id","created_at") WHERE (parent_grant_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "revocations_feed_expires_idx" ON "uts"."revocations" USING btree ("feed_expires_at");--> statement-breakpoint
CREATE INDEX "revocations_revoked_at_idx" ON "uts"."revocations" USING btree ("revoked_at");--> statement-breakpoint
CREATE INDEX "runtime_delegations_account_idx" ON "uts"."runtime_delegations" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "runtime_delegations_deadline_idx" ON "uts"."runtime_delegations" USING btree ("deadline");--> statement-breakpoint
CREATE INDEX "runtime_delegations_grant_idx" ON "uts"."runtime_delegations" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "sandbox_grants_account_idx" ON "uts"."sandbox_grants" USING btree ("account_id") WHERE (status = 'active'::uts.sandbox_grant_status);--> statement-breakpoint
CREATE INDEX "sandbox_grants_account_org_idx" ON "uts"."sandbox_grants" USING btree ("account_id","org_id");--> statement-breakpoint
CREATE INDEX "session_ingest_runtime_parents_account_idx" ON "uts"."session_ingest_runtime_parents" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "sign_in_flows_expires_idx" ON "uts"."sign_in_flows" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "sign_in_flows_gate_pass_idx" ON "uts"."sign_in_flows" USING btree ("gate_pass_id") WHERE (gate_pass_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "sign_in_flows_link_session_idx" ON "uts"."sign_in_flows" USING btree ("link_session_id") WHERE (link_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "sign_in_flows_sso_connection_idx" ON "uts"."sign_in_flows" USING btree ("sso_connection_id") WHERE (sso_connection_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "sign_in_methods_account_idx" ON "uts"."sign_in_methods" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "sign_ins_account_idx" ON "uts"."sign_ins" USING btree ("account_id","signed_in_at");--> statement-breakpoint
CREATE INDEX "sign_ins_notice_idx" ON "uts"."sign_ins" USING btree ("notice_id") WHERE (notice_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "sso_connections_org_idx" ON "uts"."sso_connections" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sso_domains_verified_domain_key" ON "uts"."sso_domains" USING btree ("domain") WHERE (status = 'verified'::uts.sso_domain_status);--> statement-breakpoint
CREATE INDEX "step_ups_account_idx" ON "uts"."step_ups" USING btree ("account_id","completed_at");--> statement-breakpoint
CREATE INDEX "step_ups_browser_session_idx" ON "uts"."step_ups" USING btree ("browser_session_id") WHERE (browser_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "step_ups_expires_idx" ON "uts"."step_ups" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "subject_operations_expires_idx" ON "uts"."subject_operations" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "subject_tombstones_deleted_key" ON "uts"."subject_tombstones" USING btree ("subject") WHERE (reason = 'account_deleted'::text);--> statement-breakpoint
CREATE INDEX "subject_tombstones_subject_idx" ON "uts"."subject_tombstones" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "third_party_clients_blocked_idx" ON "uts"."third_party_clients" USING btree ("client_id") WHERE (status = 'blocked'::uts.client_status);--> statement-breakpoint
CREATE INDEX "third_party_clients_stale_idx" ON "uts"."third_party_clients" USING btree ("cache_expires_at") WHERE (status = 'active'::uts.client_status);--> statement-breakpoint
CREATE INDEX "third_party_consents_account_idx" ON "uts"."third_party_consents" USING btree ("account_id") WHERE (status = 'active'::uts.credential_status);--> statement-breakpoint
CREATE INDEX "third_party_consents_client_idx" ON "uts"."third_party_consents" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "third_party_grant_families_account_idx" ON "uts"."third_party_grant_families" USING btree ("account_id") WHERE (status = 'active'::uts.grant_status);--> statement-breakpoint
CREATE INDEX "third_party_grant_families_client_idx" ON "uts"."third_party_grant_families" USING btree ("client_id") WHERE (status = 'active'::uts.grant_status);--> statement-breakpoint
CREATE INDEX "third_party_grant_families_consent_idx" ON "uts"."third_party_grant_families" USING btree ("consent_id");--> statement-breakpoint
CREATE INDEX "third_party_rotated_tokens_expires_idx" ON "uts"."third_party_rotated_tokens" USING btree ("family_expires_at");--> statement-breakpoint
CREATE INDEX "tickets_expires_idx" ON "uts"."tickets" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "unconfirmed_mailbox_receipts_expiry_idx" ON "uts"."unconfirmed_mailbox_receipts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "unconfirmed_mailbox_receipts_subject_idx" ON "uts"."unconfirmed_mailbox_receipts" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "web_organization_authority_domains_by_intent" ON "uts"."web_organization_authority_domains" USING btree ("intent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "web_organization_authority_pending_org" ON "uts"."web_organization_authority_holds" USING btree ("org_id") WHERE (state = 'prepared'::text);--> statement-breakpoint
CREATE INDEX "webauthn_challenges_expires_idx" ON "uts"."webauthn_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "webauthn_challenges_session_idx" ON "uts"."webauthn_challenges" USING btree ("browser_session_id") WHERE (browser_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "workflow_grants_account_idx" ON "uts"."workflow_grants" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "worktree_runtime_grants_destination_idx" ON "uts"."worktree_runtime_grants" USING btree (((destination ->> 'destinationSessionId'::text)));
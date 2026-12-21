SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TYPE "uts"."gated_action" ADD VALUE 'oidc_policy_create';--> statement-breakpoint
CREATE TABLE "uts"."pushed_authorization_requests" (
	"request_hash" "uts"."sha256" PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"params" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pushed_authorization_requests_client_id_check" CHECK (((length(client_id) >= 1) AND (length(client_id) <= 2048))),
	CONSTRAINT "pushed_authorization_requests_params_check" CHECK (((length(params) >= 1) AND (length(params) <= 3072)))
);
--> statement-breakpoint
ALTER TABLE "uts"."oidc_trust_policies" ADD COLUMN "gate_pass_id" uuid;--> statement-breakpoint
ALTER TABLE "uts"."oidc_trust_policies" ADD COLUMN "gate_pass_action" "uts"."gated_action" DEFAULT 'oidc_policy_create'::uts.gated_action NOT NULL;--> statement-breakpoint
ALTER TABLE "uts"."third_party_clients" ADD COLUMN "cache_seconds" integer DEFAULT 3600 NOT NULL;--> statement-breakpoint
CREATE INDEX "pushed_authorization_requests_expires_idx" ON "uts"."pushed_authorization_requests" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "uts"."oidc_trust_policies" ADD CONSTRAINT "oidc_trust_policies_gate_pass_fkey" FOREIGN KEY ("gate_pass_id","created_by","gate_pass_action") REFERENCES "uts"."gate_passes"("id","account_id","action") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_import_receipts_provider_subject_idx" ON "uts"."account_import_receipts" USING btree ("provider","provider_subject");--> statement-breakpoint
CREATE INDEX "bot_runtime_delegations_automation_source_idx" ON "uts"."bot_runtime_delegations" USING btree (((automation_source ->> 'subject'::text)),((automation_source ->> 'organizationId'::text))) WHERE ((revoked_at IS NULL) AND (automation_source IS NOT NULL));--> statement-breakpoint
CREATE INDEX "browser_sessions_account_revoked_idx" ON "uts"."browser_sessions" USING btree ("account_id","revoked_at") WHERE (status = 'revoked'::uts.session_status);--> statement-breakpoint
CREATE INDEX "device_codes_account_approved_idx" ON "uts"."device_codes" USING btree ("account_id","approved_at" DESC NULLS FIRST) WHERE (approved_at IS NOT NULL);--> statement-breakpoint
CREATE INDEX "email_codes_email_hash_purpose_created_idx" ON "uts"."email_codes" USING btree ("email_hash","purpose","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "email_codes_open_sign_in_email_idx" ON "uts"."email_codes" USING btree ("email") WHERE ((purpose = ANY (ARRAY['sign_in'::uts.email_code_purpose, 'mailbox_recovery'::uts.email_code_purpose])) AND (status = ANY (ARRAY['pending'::uts.email_code_status, 'exhausted'::uts.email_code_status])));--> statement-breakpoint
CREATE INDEX "email_codes_account_idx" ON "uts"."email_codes" USING btree ("account_id") WHERE (account_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "gate_passes_open_session_action_idx" ON "uts"."gate_passes" USING btree ("browser_session_id","account_id","action","passed_at") WHERE ((status = 'open'::uts.gate_pass_status) AND (browser_session_id IS NOT NULL));--> statement-breakpoint
CREATE INDEX "gate_passes_device_session_idx" ON "uts"."gate_passes" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "network_email_start_attestations_day_window_idx" ON "uts"."network_email_start_attestations" USING btree ("day_started_at","window_started_at");--> statement-breakpoint
CREATE INDEX "notices_pending_created_idx" ON "uts"."notices" USING btree ("created_at","next_attempt_at") WHERE (delivery = 'pending'::uts.notice_delivery);--> statement-breakpoint
CREATE INDEX "org_bot_keys_creator_org_idx" ON "uts"."org_bot_keys" USING btree ("created_by","org_id") WHERE (status = ANY (ARRAY['active'::uts.bot_key_status, 'kept'::uts.bot_key_status]));--> statement-breakpoint
CREATE INDEX "org_bot_keys_org_expires_live_idx" ON "uts"."org_bot_keys" USING btree ("org_id","expires_at") WHERE (status <> 'revoked'::uts.bot_key_status);--> statement-breakpoint
CREATE INDEX "personal_access_tokens_account_expires_active_idx" ON "uts"."personal_access_tokens" USING btree ("account_id","expires_at") WHERE (status = 'active'::uts.credential_status);--> statement-breakpoint
CREATE INDEX "refresh_grants_account_revoked_status_idx" ON "uts"."refresh_grants" USING btree ("account_id","client_id","revoked_at") WHERE (status = 'revoked'::uts.grant_status);--> statement-breakpoint
CREATE INDEX "runtime_handles_expires_idx" ON "uts"."runtime_handles" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "sign_in_flows_workos_connection_consumed_idx" ON "uts"."sign_in_flows" USING btree ("workos_connection_id","consumed_at") WHERE ((provider = 'workos'::uts.sign_in_provider) AND (intent = 'sign_in'::uts.sign_in_intent) AND (status = 'consumed'::uts.code_status));--> statement-breakpoint
CREATE INDEX "sign_in_methods_provider_verified_email_idx" ON "uts"."sign_in_methods" USING btree ("provider","verified_email") WHERE (verified_email IS NOT NULL);--> statement-breakpoint
CREATE INDEX "sign_ins_device_session_idx" ON "uts"."sign_ins" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "step_ups_device_session_idx" ON "uts"."step_ups" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "step_ups_passkey_credential_idx" ON "uts"."step_ups" USING btree ("passkey_credential_id");--> statement-breakpoint
CREATE INDEX "third_party_grant_families_client_id_idx" ON "uts"."third_party_grant_families" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "third_party_grant_families_expires_idx" ON "uts"."third_party_grant_families" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "third_party_grant_families_revoked_idx" ON "uts"."third_party_grant_families" USING btree ("id") WHERE (status = 'revoked'::uts.grant_status);--> statement-breakpoint
CREATE INDEX "tickets_account_idx" ON "uts"."tickets" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "webauthn_challenges_account_idx" ON "uts"."webauthn_challenges" USING btree ("account_id") WHERE (account_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "workflow_grants_org_account_active_idx" ON "uts"."workflow_grants" USING btree ("org_id","account_id") WHERE (status = 'active'::uts.grant_status);--> statement-breakpoint
CREATE INDEX "workspace_sidebar_grants_expires_idx" ON "uts"."workspace_sidebar_grants" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "worktree_runtime_grants_deadline_idx" ON "uts"."worktree_runtime_grants" USING btree ("deadline");--> statement-breakpoint
ALTER TABLE "uts"."oidc_trust_policies" ADD CONSTRAINT "oidc_trust_policies_gate_pass_key" UNIQUE("gate_pass_id");--> statement-breakpoint
ALTER TABLE "uts"."oidc_trust_policies" ADD CONSTRAINT "oidc_trust_policies_gate_pass_action_check" CHECK ((gate_pass_action = 'oidc_policy_create'::uts.gated_action));--> statement-breakpoint
ALTER TABLE "uts"."third_party_clients" ADD CONSTRAINT "third_party_clients_cache_seconds_check" CHECK (((cache_seconds >= 300) AND (cache_seconds <= 86400)));
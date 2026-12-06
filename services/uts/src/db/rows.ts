import { AuditEventSchema } from '@kilocode/sts-contracts';
import {
  SESSION_INGEST_RUNTIME_PARENT_KINDS,
  SessionIngestRootSessionIdSchema,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { FeedEntriesSchema } from '../revocation/entries';
import * as enums from './enums';

/**
 * Row schemas for every identity-store table, as `pg` decodes them through `identityStoreTypes`:
 * `bigint` and `xid8` as `bigint`, `timestamptz` as `Date`, `bytea` as bytes, `inet` as text, and
 * `jsonb` as parsed JSON. Statements validate their rows against these at the database boundary.
 * `test/db/schema-drift.test.ts` fails when a column or its nullability differs from the schema.
 */

const uuid = z.uuid();
const timestamp = z.date();
const bytes = z.instanceof(Uint8Array);
const sha256 = bytes.refine(value => value.byteLength === 32, 'expected a 32-byte hash');
const jsonObject = z.record(z.string(), z.unknown());

/**
 * `pg` decodes only built-in array types. Enum arrays and arrays of a domain arrive as array
 * literals; their items here never need quoting, so a literal is a comma list in braces.
 */
const SIMPLE_ARRAY_LITERAL = /^\{([a-z0-9_-]+(,[a-z0-9_-]+)*)?\}$/;
function literalArray<Item extends z.ZodType<string, string>>(item: Item) {
  return z
    .string()
    .regex(SIMPLE_ARRAY_LITERAL)
    .transform(literal => (literal === '{}' ? [] : literal.slice(1, -1).split(',')))
    .pipe(z.array(item));
}

const amr = literalArray(z.enum(enums.AUTH_METHODS));
const network = {
  client_ip: z.string().nullable(),
  asn: z.number().int().nullable(),
  country: z.string().nullable(),
  city: z.string().nullable(),
};

export const AccountRowSchema = z.strictObject({
  id: z.string(),
  primary_email: z.string(),
  status: z.enum(enums.ACCOUNT_STATUSES),
  blocked_at: timestamp.nullable(),
  event_version: z.bigint(),
  created_at: timestamp,
  updated_at: timestamp,
  sign_in_denied_audited_at: timestamp.nullable(),
  imported_at: timestamp.nullable(),
  revoked_before: timestamp.nullable(),
  status_version: z.bigint(),
  email_version: z.bigint(),
  credential_import_version: z.bigint().nullable(),
  credential_recovery_required: z.boolean(),
});

export const SsoConnectionRowSchema = z.strictObject({
  id: uuid,
  org_id: uuid,
  workos_connection_id: z.string(),
  status: z.enum(enums.SSO_CONNECTION_STATUSES),
  created_at: timestamp,
  updated_at: timestamp,
  workos_organization_id: z.string().nullable(),
  selected_sso_activation: uuid,
});

export const SsoDomainRowSchema = z.strictObject({
  id: uuid,
  org_id: uuid,
  domain: z.string(),
  status: z.enum(enums.SSO_DOMAIN_STATUSES),
  dns_challenge_hash: sha256.nullable(),
  requested_at: timestamp,
  verified_at: timestamp.nullable(),
});

export const OrgSsoPolicyRowSchema = z.strictObject({
  org_id: uuid,
  enforcement: z.enum(enums.SSO_ENFORCEMENTS),
  event_version: z.bigint(),
  updated_at: timestamp,
});

export const OrgMembershipRowSchema = z.strictObject({
  org_id: uuid,
  account_id: z.string(),
  role: z.enum(enums.ORG_ROLES),
  status: z.enum(enums.MEMBERSHIP_STATUSES),
  removed_at: timestamp.nullable(),
  event_version: z.bigint(),
  updated_at: timestamp,
});

export const SignInMethodRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  provider: z.enum(enums.SIGN_IN_PROVIDERS),
  provider_subject: z.string(),
  verified_email: z.string().nullable(),
  sso_connection_id: uuid.nullable(),
  added_at: timestamp,
  last_used_at: timestamp.nullable(),
  gate_pass_id: uuid.nullable(),
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  legacy_credential_ref: sha256.nullable(),
  provider_flow_hash: sha256.nullable(),
  email_code_id: uuid.nullable(),
});

export const PasskeyCredentialRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  credential_id: bytes,
  public_key: bytes,
  sign_count: z.bigint(),
  aaguid: uuid.nullable(),
  transports: z.array(z.string()),
  backup_eligible: z.boolean(),
  backed_up: z.boolean(),
  rp_id: z.string(),
  name: z.string(),
  added_at: timestamp,
  last_used_at: timestamp.nullable(),
  user_handle: bytes,
  gate_pass_id: uuid.nullable(),
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  denied_audited_at: timestamp.nullable(),
  imported_at: timestamp.nullable(),
  last_challenge_hash: sha256.nullable(),
  registration_challenge_hash: sha256.nullable(),
});

export const BrowserSessionRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  /** Null for a session the legacy bridge created, which has no sign-in cookie. */
  token_hash: sha256.nullable(),
  auth_time: timestamp,
  amr,
  created_at: timestamp,
  last_seen_at: timestamp,
  idle_expires_at: timestamp,
  expires_at: timestamp,
  user_agent: z.string().nullable(),
  ...network,
  status: z.enum(enums.SESSION_STATUSES),
  revoked_at: timestamp.nullable(),
  revoke_reason: z.enum(enums.REVOKE_REASONS).nullable(),
  denied_audited_at: timestamp.nullable(),
  cleanup_kept_at: timestamp.nullable(),
  device_key_hash: sha256.nullable(),
  /** The web BFF's handle (migration 0013): its hash, issue time and the sign-in it carries. */
  handle_hash: sha256.nullable(),
  handle_issued_at: timestamp.nullable(),
  handle_auth_time: timestamp.nullable(),
  handle_amr: amr.nullable(),
  sso_connection_id: z.string().nullable(),
  sso_organization_id: z.string().nullable(),
  selected_sso_activation: uuid.nullable(),
});

export const DeviceSessionRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  client_class: z.enum(enums.CLIENT_CLASSES),
  device_label: z.string(),
  platform: z.string(),
  auth_time: timestamp,
  amr,
  created_at: timestamp,
  last_seen_at: timestamp,
  ...network,
  status: z.enum(enums.SESSION_STATUSES),
  revoked_at: timestamp.nullable(),
  revoke_reason: z.enum(enums.REVOKE_REASONS).nullable(),
});

export const GatePassRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  browser_session_id: uuid.nullable(),
  device_session_id: uuid.nullable(),
  tier: z.enum(enums.GATE_TIERS),
  action: z.enum(enums.GATED_ACTIONS),
  satisfied_by: literalArray(z.enum(enums.GATE_CHECKS)),
  passed_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.GATE_PASS_STATUSES),
  consumed_at: timestamp.nullable(),
  email_proof_id: uuid.nullable(),
});

export const StepUpRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  browser_session_id: uuid.nullable(),
  device_session_id: uuid.nullable(),
  purpose: z.enum(enums.STEP_UP_PURPOSES),
  passkey_credential_id: uuid,
  completed_at: timestamp,
  expires_at: timestamp,
  sso_auth_time: timestamp.nullable(),
  client_ip: z.string().nullable(),
  challenge_hash: sha256.nullable(),
});

export const RefreshGrantRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  device_session_id: uuid,
  client_id: z.string(),
  client_class: z.enum(enums.CLIENT_CLASSES),
  token_hash: sha256,
  dpop_jkt: sha256,
  allowed_scopes: z.array(z.string()),
  org_id: uuid.nullable(),
  created_at: timestamp,
  last_used_at: timestamp,
  idle_expires_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.GRANT_STATUSES),
  revoked_at: timestamp.nullable(),
  revoke_reason: z.enum(enums.REVOKE_REASONS).nullable(),
  denied_audited_at: timestamp.nullable(),
  /** The app grant a widget grant was exchanged from (migration 0024); null for any other grant. */
  parent_grant_id: uuid.nullable(),
  /** The environment a widget grant's audit rows name (migration 0024); null for any other grant. */
  audit_environment: z.enum(['development', 'staging', 'production']).nullable(),
  /** The widget grant's issuer revision, allocated at insert (migration 0041). */
  widget_revision: z.bigint().nullable(),
  selected_sso_connection: z.string().nullable(),
  selected_sso_organization: z.string().nullable(),
  selected_sso_activation: uuid.nullable(),
});

export const ThirdPartyClientRowSchema = z.strictObject({
  client_id: z.string(),
  client_name: z.string(),
  redirect_uris: z.array(z.string()),
  document: jsonObject,
  etag: z.string().nullable(),
  fetched_at: timestamp,
  cache_expires_at: timestamp,
  status: z.enum(enums.CLIENT_STATUSES),
});

export const ThirdPartyConsentRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  client_id: z.string(),
  org_id: uuid.nullable(),
  scopes: z.array(z.string()),
  gate_pass_id: uuid,
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  granted_at: timestamp,
  status: z.enum(enums.CREDENTIAL_STATUSES),
  revoked_at: timestamp.nullable(),
  selected_sso_activation: uuid.nullable(),
});

export const ThirdPartyGrantFamilyRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  client_id: z.string(),
  consent_id: uuid,
  scopes: z.array(z.string()),
  org_id: uuid.nullable(),
  auth_time: timestamp,
  amr,
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.GRANT_STATUSES),
  revoked_at: timestamp.nullable(),
  revoke_reason: z.enum(enums.REVOKE_REASONS).nullable(),
  denied_audited_at: timestamp.nullable(),
  selected_sso_browser_session_id: uuid.nullable(),
  selected_sso_connection: z.string().nullable(),
  selected_sso_organization: z.string().nullable(),
});

export const ThirdPartyRefreshTokenRowSchema = z.strictObject({
  family_id: uuid,
  token_hash: sha256,
  issued_at: timestamp,
  idle_expires_at: timestamp,
});

export const ThirdPartyRotatedTokenRowSchema = z.strictObject({
  token_key: uuid,
  family_id: uuid,
  family_expires_at: timestamp,
});

export const AuthorizationCodeRowSchema = z.strictObject({
  code_hash: sha256,
  client_id: z.string(),
  client_kind: z.enum(enums.CLIENT_KINDS),
  account_id: z.string(),
  browser_session_id: uuid.nullable(),
  redirect_uri: z.string(),
  resources: literalArray(z.string()),
  scopes: z.array(z.string()),
  org_id: uuid.nullable(),
  code_challenge: z.string(),
  dpop_jkt: sha256.nullable(),
  auth_time: timestamp,
  amr,
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.CODE_STATUSES),
  consumed_at: timestamp.nullable(),
  consent_id: uuid.nullable(),
  grant_id: uuid.nullable(),
  selected_sso_connection: z.string().nullable(),
  selected_sso_organization: z.string().nullable(),
  selected_sso_activation: uuid.nullable(),
});

export const DeviceCodeRowSchema = z.strictObject({
  id: uuid,
  device_code_hash: sha256,
  user_code_hash: sha256,
  client_id: z.string(),
  scopes: z.array(z.string()),
  created_at: timestamp,
  expires_at: timestamp,
  poll_interval_seconds: z.number().int(),
  last_polled_at: timestamp.nullable(),
  user_agent: z.string().nullable(),
  ...network,
  status: z.enum(enums.DEVICE_CODE_STATUSES),
  account_id: z.string().nullable(),
  gate_pass_id: uuid.nullable(),
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  approved_at: timestamp.nullable(),
  denied_at: timestamp.nullable(),
  consumed_at: timestamp.nullable(),
  auth_time: timestamp.nullable(),
  amr: amr.nullable(),
  grant_id: uuid.nullable(),
  dpop_jkt: sha256.nullable(),
  anonymous_writer: z.string().nullable(),
  approval_source: z.string().nullable(),
});

export const EmailCodeRowSchema = z.strictObject({
  id: uuid,
  purpose: z.enum(enums.EMAIL_CODE_PURPOSES),
  email_hash: sha256,
  account_id: z.string().nullable(),
  code_hash: sha256.nullable(),
  attempts: z.number().int(),
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.EMAIL_CODE_STATUSES),
  consumed_at: timestamp.nullable(),
  address: z.enum(enums.EMAIL_CODE_ADDRESSES).nullable(),
  email: z.string().nullable(),
  link_hash: sha256.nullable(),
  return_to: z.string().nullable(),
  binder_hash: sha256.nullable(),
});

export const EmailCodeLimitRowSchema = z.strictObject({
  purpose: z.enum(enums.EMAIL_CODE_PURPOSES),
  email_hash: sha256,
  hour_started_at: timestamp,
  sent_in_hour: z.number().int(),
  day_started_at: timestamp,
  failures_in_day: z.number().int(),
  status: z.enum(enums.EMAIL_CODE_LIMIT_STATUSES),
  stopped_until: timestamp.nullable(),
  links_in_hour: z.number().int(),
});

export const TicketRowSchema = z.strictObject({
  ticket_hash: sha256,
  purpose: z.enum(enums.TICKET_PURPOSES),
  audience: z.string(),
  account_id: z.string(),
  resource: z.string().nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.CODE_STATUSES),
  consumed_at: timestamp.nullable(),
  grant_id: uuid.nullable(),
  client_id: z.string(),
  org_id: uuid.nullable(),
  denied_audited_at: timestamp.nullable(),
  web_session_id: uuid.nullable(),
});

export const WebauthnChallengeRowSchema = z.strictObject({
  challenge_hash: sha256,
  ceremony: z.enum(enums.WEBAUTHN_CEREMONIES),
  rp_id: z.string(),
  account_id: z.string().nullable(),
  browser_session_id: uuid.nullable(),
  user_handle: bytes.nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.CODE_STATUSES),
  consumed_at: timestamp.nullable(),
});

export const SignInFlowRowSchema = z.strictObject({
  state_hash: sha256,
  provider: z.enum(enums.SIGN_IN_PROVIDERS),
  binder_hash: sha256,
  intent: z.enum(enums.SIGN_IN_INTENTS),
  link_session_id: uuid.nullable(),
  gate_pass_id: uuid.nullable(),
  sso_connection_id: uuid.nullable(),
  return_to: z.string(),
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.CODE_STATUSES),
  consumed_at: timestamp.nullable(),
  selected_sso_activation: uuid.nullable(),
  method_proof_hash: sha256.nullable(),
});

export const SignInPendingSignUpRowSchema = z.strictObject({
  id: uuid,
  admission_id: uuid,
  provider: z.enum(enums.SIGN_IN_PROVIDERS),
  subject: z.string(),
  email: z.string(),
  email_proven: z.boolean(),
  method: z.enum(enums.AUTH_METHODS),
  turnstile_passed: z.boolean(),
  client_id: z.string().nullable(),
  hosted_domain: z.string().nullable(),
  name: z.string().nullable(),
  image_url: z.string().nullable(),
  return_to: z.string(),
  cookie_hash: sha256,
  created_at: timestamp,
  expires_at: timestamp,
  consumed_at: timestamp.nullable(),
});

const GuidedProviderAttemptRowSchema = z.strictObject({
  environment: z.string(),
  intent_id: uuid,
  provider: z.enum(enums.SIGN_IN_PROVIDERS),
  registration: z.string(),
  launch_hash: sha256,
  state_hash: sha256.nullable(),
  binder_hash: sha256.nullable(),
  expires_at: timestamp,
  callback_started_at: timestamp.nullable(),
  settled_at: timestamp.nullable(),
  subject: z.string().nullable(),
  issuer: z.string().nullable(),
  verified_email: z.string().nullable(),
  app_organization_id: uuid.nullable(),
  workos_organization_id: z.string().nullable(),
  workos_connection_id: z.string().nullable(),
  sso_verified_domain: z.string().nullable(),
  completion_hash: sha256.nullable(),
  claimed_at: timestamp.nullable(),
  flow_id: uuid.nullable(),
  import_account_id: z.string().nullable(),
  import_web_flow_id: uuid.nullable(),
  import_legacy_provider_subject: z.string().nullable(),
});

const GuidedSigninContinuationRowSchema = z.strictObject({
  environment: z.string(),
  flow_id: uuid,
  binder_hash: sha256,
  return_to: z.string(),
  expires_at: timestamp,
});

const GuidedResumeGrantRowSchema = z.strictObject({
  environment: z.string(),
  intent_id: uuid,
  flow_id: uuid,
  account_id: z.string(),
  resume_hash: sha256,
});

export const AccountUserCodeFailureRowSchema = z.strictObject({
  account_id: z.string(),
  failures: z.number().int(),
  window_started_at: timestamp,
});

export const NetworkUserCodeFailureRowSchema = z.strictObject({
  client_network: z.string(),
  failures: z.number().int(),
  window_started_at: timestamp,
});

export const NetworkEmailCodeFailureRowSchema = z.strictObject({
  client_network: z.string(),
  failures: z.number().int(),
  window_started_at: timestamp,
});

export const PersonalAccessTokenRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  name: z.string(),
  token_hash: sha256,
  last_four: z.string(),
  audience: z.string(),
  scope: z.string(),
  org_id: uuid.nullable(),
  gate_pass_id: uuid,
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  created_at: timestamp,
  expires_at: timestamp,
  last_used_at: timestamp.nullable(),
  last_used_ip: z.string().nullable(),
  last_used_asn: z.number().int().nullable(),
  last_used_country: z.string().nullable(),
  status: z.enum(enums.CREDENTIAL_STATUSES),
  revoked_at: timestamp.nullable(),
  revoke_reason: z.enum(enums.REVOKE_REASONS).nullable(),
});

export const OrgBotKeyRowSchema = z.strictObject({
  id: uuid,
  org_id: uuid,
  created_by: z.string(),
  name: z.string(),
  token_hash: sha256,
  last_four: z.string(),
  audience: z.string(),
  scope: z.string(),
  /** NULL once the creator's account is deleted; only a flagged, kept or revoked key has none. */
  gate_pass_id: uuid.nullable(),
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  created_at: timestamp,
  expires_at: timestamp,
  last_used_at: timestamp.nullable(),
  status: z.enum(enums.BOT_KEY_STATUSES),
  flagged_at: timestamp.nullable(),
  kept_by: z.string().nullable(),
  kept_at: timestamp.nullable(),
  revoked_at: timestamp.nullable(),
  revoked_by: z.string().nullable(),
});

export const CiTrustPolicyRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  org_id: uuid.nullable(),
  gate_pass_id: uuid,
  gate_pass_action: z.enum(enums.GATED_ACTIONS),
  repository: z.string(),
  repository_id: z.bigint(),
  ref_pattern: z.string().nullable(),
  environment: z.string().nullable(),
  audience: z.string(),
  scopes: z.array(z.string()),
  created_at: timestamp,
  updated_at: timestamp,
  status: z.enum(enums.CREDENTIAL_STATUSES),
  revoked_at: timestamp.nullable(),
});

export const SandboxGrantRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  sandbox_session_id: z.string(),
  allowed_scopes: z.array(z.string()),
  org_id: uuid.nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  status: z.enum(enums.SANDBOX_GRANT_STATUSES),
  ended_at: timestamp.nullable(),
  authorization_id: z.string(),
  allocation_id: z.string(),
});

export const SessionIngestRuntimeParentRowSchema = z.strictObject({
  id: uuid,
  kind: z.enum(SESSION_INGEST_RUNTIME_PARENT_KINDS),
  environment: UtsEnvironmentSchema,
  account_id: z.string(),
  org_id: uuid.nullable(),
  root_session_id: SessionIngestRootSessionIdSchema,
  created_at: timestamp,
  expires_at: timestamp,
  ended_at: timestamp.nullable(),
});

export const WorkflowGrantRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  purpose: z.string(),
  requesting_workload: z.string(),
  client_id: z.string(),
  allowed_scopes: z.array(z.string()),
  org_id: uuid.nullable(),
  created_at: timestamp,
  status: z.enum(enums.GRANT_STATUSES),
  revoked_at: timestamp.nullable(),
  source_bound: z.boolean(),
});

export const RevocationRowSchema = z.strictObject({
  id: z.bigint(),
  kind: z.enum(enums.REVOCATION_KINDS),
  subject_id: z.string(),
  revoked_before: timestamp.nullable(),
  revoked_at: timestamp,
  feed_expires_at: timestamp,
});

export const SubjectOperationRowSchema = z.strictObject({
  operation_id: uuid,
  operation: z.enum(enums.SUBJECT_OPERATIONS),
  target: z.string(),
  source_version: z.bigint(),
  feed_entries: z.array(z.unknown()),
  created_at: timestamp,
  expires_at: timestamp,
  credential_target_ref: sha256.nullable(),
  credential_recovery_required: z.boolean(),
});

export const SubjectTombstoneRowSchema = z.strictObject({
  id: z.bigint(),
  subject: z.string(),
  operation: z.enum(enums.SUBJECT_OPERATIONS),
  reason: z.string().nullable(),
  source_version: z.bigint(),
  operation_id: uuid,
  created_at: timestamp,
});

export const CredentialRemovalFenceRowSchema = z.strictObject({
  subject: z.string(),
  target_ref: sha256,
  effective_ref: sha256.nullable(),
  source_version: z.bigint(),
  legacy_class: z.enum(['passkey', 'sso']).nullable(),
});

export const AuthorityHoldRowSchema = z.strictObject({
  intent_id: uuid,
  subject: z.string(),
  predecessor_version: z.bigint(),
  last_version: z.bigint(),
  batch_digest: sha256,
  state: z.enum(['prepared', 'committed', 'aborted']),
  applied_count: z.number().int().nonnegative(),
  saved_status: z.enum(enums.ACCOUNT_STATUSES).nullable(),
  saved_blocked_at: timestamp.nullable(),
  created_at: timestamp,
  resolved_at: timestamp.nullable(),
});

export const AuthorityHoldEffectRowSchema = z.strictObject({
  operation_id: uuid,
  intent_id: uuid,
  position: z.number().int().positive(),
  effect_kind: z.string(),
  effect_digest: sha256,
  settled_result: z.json().nullable(),
});

export const AppAccountEventRowSchema = z.strictObject({
  event_id: uuid,
  event_type: z.literal('user.created'),
  account_id: z.string(),
  primary_email: z.string(),
  occurred_at: timestamp,
});

export const DpopProofRowSchema = z.strictObject({
  jkt: sha256,
  jti: z.string(),
  expires_at: timestamp,
});

export const NoticeRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  kind: z.enum(enums.NOTICE_KINDS),
  details: jsonObject,
  audit_event_id: uuid.nullable(),
  created_at: timestamp,
  delivery: z.enum(enums.NOTICE_DELIVERIES),
  delivered_at: timestamp.nullable(),
  failed_at: timestamp.nullable(),
  read_at: timestamp.nullable(),
  next_attempt_at: timestamp,
  rounds: z.number().int().min(0).max(3),
  claim_id: uuid.nullable(),
  claimed_at: timestamp.nullable(),
  recipient_email: z.string().nullable(),
  old_email: z.string().nullable(),
});

export const NoticeAttemptRowSchema = z.strictObject({
  notice_id: uuid,
  round: z.number().int().min(1).max(3),
  position: z.number().int().min(1).max(2),
  channel: z.enum(enums.NOTICE_CHANNELS),
  outcome: z.enum(enums.NOTICE_ATTEMPT_OUTCOMES),
  attempted_at: timestamp,
});

export const KnownDeviceRowSchema = z.strictObject({
  account_id: z.string(),
  device_key: sha256,
  first_seen_at: timestamp,
  last_seen_at: timestamp,
});

export const KnownNetworkRowSchema = z.strictObject({
  account_id: z.string(),
  network_key: z.string(),
  first_seen_at: timestamp,
  last_seen_at: timestamp,
});

export const SignInRowSchema = z.strictObject({
  id: uuid,
  account_id: z.string(),
  session_kind: z.enum(enums.SIGN_IN_SESSION_KINDS),
  browser_session_id: uuid.nullable(),
  device_session_id: uuid.nullable(),
  signed_in_at: timestamp,
  amr,
  device_label: z.string().nullable(),
  platform: z.string().nullable(),
  ...network,
  new_device: z.boolean(),
  new_network: z.boolean(),
  notice_id: uuid.nullable(),
});

export const AuditEventRowSchema = z.strictObject({
  id: z.bigint(),
  txid: z.bigint(),
  shard: z.number().int().min(0).max(7),
  created_at: timestamp,
  event_id: uuid,
  event_type: z.string(),
  account_id: z.string().nullable(),
  event: AuditEventSchema,
});

export const AuditRelayWatermarkRowSchema = z.strictObject({
  shard: z.number().int().min(0).max(7),
  last_txid: z.bigint(),
  last_id: z.bigint(),
  last_seq: z.bigint(),
  updated_at: timestamp,
});

export const AppAttestKeyRowSchema = z.strictObject({
  key_id: sha256,
  public_key: bytes,
  sign_count: z.bigint(),
  created_at: timestamp,
  last_used_at: timestamp,
  last_code_hash: sha256.nullable(),
});

export const CodeAttestationRowSchema = z.strictObject({
  code_hash: sha256,
  attestation_type: z.enum(enums.IDENTITY_STORE_ENUMS.attestation_type).nullable(),
  key_id: sha256.nullable(),
  state: z.enum(enums.ATTESTATION_STATES),
  claim_id: uuid,
  claimed_at: timestamp,
  settled_at: timestamp.nullable(),
});

/** Each row schema by its table name in the `uts` schema. */
export const IDENTITY_STORE_TABLES = {
  accounts: AccountRowSchema,
  account_import_receipts: z.strictObject({
    account_id: z.string(),
    provider: z.enum(enums.SIGN_IN_PROVIDERS),
    provider_subject: z.string(),
    xid: z.bigint(),
  }),
  sso_connections: SsoConnectionRowSchema,
  sso_domains: SsoDomainRowSchema,
  org_sso_policies: OrgSsoPolicyRowSchema,
  org_memberships: OrgMembershipRowSchema,
  sign_in_methods: SignInMethodRowSchema,
  passkey_credentials: PasskeyCredentialRowSchema,
  browser_sessions: BrowserSessionRowSchema,
  device_sessions: DeviceSessionRowSchema,
  gate_passes: GatePassRowSchema,
  step_ups: StepUpRowSchema,
  refresh_grants: RefreshGrantRowSchema,
  runtime_delegation_pepper_generations: z.strictObject({
    environment: z.enum(['production', 'development']),
    generation: z.number().int().positive(),
  }),
  runtime_delegation_revoked_keys: z.strictObject({ kid: z.string() }),
  bot_runtime_delegations: z.strictObject({
    id: uuid,
    environment: z.enum(['production', 'development']),
    work_grant_id: uuid,
    launch_scope: z.string(),
    launch_issued_at: timestamp,
    launch_kid: z.string(),
    deadline: timestamp,
    pepper_generation: z.number().int().positive(),
    pepper_tag: sha256,
    revoked_at: timestamp.nullable(),
    automation_source: jsonObject.nullable(),
  }),
  bot_runtime_stops: z.strictObject({
    environment: z.enum(['production', 'development']),
    id: uuid,
    expires_at: timestamp,
  }),
  discord_run_streams: z.strictObject({
    run_id: uuid,
    reference: uuid,
    kilo_session_id: z.string(),
    payer_id: z.string(),
    payer_org: uuid.nullable(),
  }),
  discord_run_stream_tickets: z.strictObject({
    ticket_hash: sha256,
    run_id: uuid,
    expires_at: timestamp,
    consumed_at: timestamp.nullable(),
    superseded_at: timestamp.nullable(),
  }),
  runtime_delegations: z.strictObject({
    id: uuid,
    actor: z.literal('cloud-agent-next'),
    environment: z.string(),
    account_id: z.string(),
    grant_id: uuid,
    client_id: z.string(),
    org_id: uuid.nullable(),
    subject_scope: z.string(),
    subject_issued_at: timestamp,
    subject_token_id: uuid,
    subject_kid: z.string(),
    scope: z.literal('kilo-gateway:inference'),
    deadline: timestamp,
    pepper_generation: z.number().int().positive(),
    pepper_tag: sha256,
  }),
  third_party_clients: ThirdPartyClientRowSchema,
  third_party_consents: ThirdPartyConsentRowSchema,
  third_party_grant_families: ThirdPartyGrantFamilyRowSchema,
  third_party_refresh_tokens: ThirdPartyRefreshTokenRowSchema,
  third_party_rotated_tokens: ThirdPartyRotatedTokenRowSchema,
  authorization_codes: AuthorizationCodeRowSchema,
  device_codes: DeviceCodeRowSchema,
  email_codes: EmailCodeRowSchema,
  email_code_limits: EmailCodeLimitRowSchema,
  tickets: TicketRowSchema,
  preview_sessions: z.strictObject({
    ticket_hash: sha256,
    credential_hash: sha256,
    binding: jsonObject,
    expires_at: timestamp,
  }),
  webauthn_challenges: WebauthnChallengeRowSchema,
  sign_in_flows: SignInFlowRowSchema,
  sign_in_pending_signups: SignInPendingSignUpRowSchema,
  guided_provider_attempts: GuidedProviderAttemptRowSchema,
  guided_signin_continuations: GuidedSigninContinuationRowSchema,
  guided_resume_grants: GuidedResumeGrantRowSchema,
  account_user_code_failures: AccountUserCodeFailureRowSchema,
  network_user_code_failures: NetworkUserCodeFailureRowSchema,
  network_email_code_failures: NetworkEmailCodeFailureRowSchema,
  personal_access_tokens: PersonalAccessTokenRowSchema,
  org_bot_keys: OrgBotKeyRowSchema,
  ci_trust_policies: CiTrustPolicyRowSchema,
  sandbox_grants: SandboxGrantRowSchema,
  retired_sandbox_sessions: z.strictObject({
    sandbox_session_id: z.string(),
    authorization_id: z.string(),
    allocation_id: z.string(),
    retired_at: timestamp,
  }),
  runtime_handles: z.strictObject({
    sandbox_grant_id: uuid,
    credential_hash: sha256,
    binding: jsonObject,
    expires_at: timestamp,
  }),
  session_ingest_runtime_parents: SessionIngestRuntimeParentRowSchema,
  workflow_grants: WorkflowGrantRowSchema,
  work_sources: z.strictObject({
    grant_id: uuid,
    environment: UtsEnvironmentSchema,
    kind: z.enum(['run', 'installation', 'sandbox', 'root']),
    audience: z.string(),
    target: z.string(),
    principal: z.enum(['session', 'security_actor', 'webhook_bot']),
    sso_connection_id: z.string().nullable(),
    sso_organization_id: z.string().nullable(),
    parent_grant_id: uuid.nullable(),
    derivation_scope: z.string().nullable(),
  }),
  worktree_runtime_grants: z.strictObject({
    id: uuid,
    account_id: z.string(),
    browser_session_id: uuid,
    org_id: uuid.nullable(),
    subject_issued_at: timestamp,
    subject_kid: z.string(),
    destination: jsonObject,
    binding: jsonObject,
    issued_at: timestamp,
    deadline: timestamp,
  }),
  worktree_runtime_grant_revocations: z.strictObject({ id: uuid, binding: jsonObject }),
  workspace_sidebar_grants: z.strictObject({
    id: uuid,
    authorization_id: uuid,
    account_id: z.string(),
    browser_session_id: uuid,
    org_id: uuid.nullable(),
    subject_issued_at: timestamp,
    subject_kid: z.string(),
    parent_binding: jsonObject,
    expires_at: timestamp,
    ended_at: timestamp.nullable(),
  }),
  revocations: RevocationRowSchema,
  dpop_proofs: DpopProofRowSchema,
  notices: NoticeRowSchema,
  notice_attempts: NoticeAttemptRowSchema,
  known_devices: KnownDeviceRowSchema,
  known_networks: KnownNetworkRowSchema,
  sign_ins: SignInRowSchema,
  subject_operations: SubjectOperationRowSchema,
  subject_tombstones: SubjectTombstoneRowSchema,
  credential_removal_fences: CredentialRemovalFenceRowSchema,
  authority_holds: AuthorityHoldRowSchema,
  authority_hold_effects: AuthorityHoldEffectRowSchema,
  pending_mailbox_moves: z.strictObject({
    subject: z.string(),
    primary_email: z.string(),
    source_version: z.bigint(),
  }),
  guided_mailbox_import_proofs: z.strictObject({
    account_id: z.string(),
    mailbox_fingerprint: sha256,
    email_version: z.bigint(),
  }),
  unconfirmed_mailbox_receipts: z.strictObject({
    operation_id: uuid,
    subject: z.string(),
    effect_digest: sha256,
    outcome: z.enum(['applied', 'already_applied', 'no_subject', 'refused']),
    mailbox_action: z.enum(['confirm_with_existing_method', 'assisted_recovery']).nullable(),
    expires_at: timestamp,
  }),
  absent_membership_receipts: z.strictObject({
    operation_id: uuid,
    subject: z.string(),
    effect_digest: sha256,
  }),
  web_account_mirrors: z.strictObject({
    subject: z.string(),
    source_version: z.bigint(),
    snapshot_hash: bytes,
    deleted: z.boolean(),
    feed_entries: FeedEntriesSchema,
  }),
  web_invalidation_floors: z.strictObject({
    subject: z.string(),
    source_version: z.bigint(),
    operation_id: uuid,
  }),
  web_authority_readiness: z.strictObject({
    environment: z.enum(['development', 'staging', 'production']),
    fresh_until: timestamp,
    generation: z.bigint(),
  }),
  web_organization_authority_holds: z.strictObject({
    intent_id: uuid,
    org_id: uuid,
    predecessor_version: z.bigint(),
    operation_id: uuid,
    effect: z.json().nullable(),
    batch_digest: sha256,
    state: z.enum(['prepared', 'committed', 'aborted']),
  }),
  web_organization_authority_domains: z.strictObject({ domain: z.string(), intent_id: uuid }),
  app_account_events: AppAccountEventRowSchema,
  audit_events: AuditEventRowSchema,
  audit_relay_watermarks: AuditRelayWatermarkRowSchema,
  app_attest_keys: AppAttestKeyRowSchema,
  code_attestations: CodeAttestationRowSchema,
} as const;

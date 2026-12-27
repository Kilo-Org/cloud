import { afterAll, afterEach, beforeAll } from 'vitest';
import { TestDatabase } from './harness';

export const INSUFFICIENT_PRIVILEGE = '42501';

export const SIGN_IN_RETENTION_TABLES = [
  'email_codes',
  'email_code_limits',
  'account_user_code_failures',
  'network_user_code_failures',
  'network_email_code_failures',
  'network_email_sign_in_starts',
  'network_email_start_attestations',
  'email_start_play_decode_budget',
  'play_decode_budget',
  'webauthn_challenges',
  'step_ups',
  'secret_crud_confirmations',
  'device_codes',
  'sign_in_pending_signups',
  'sign_in_signup_ja4',
];

/** Tables with baseline app SELECT (JA4 has column grants); narrower writes are listed separately. */
export const APP_SELECT_TABLES = [
  'authorization_codes',
  'refresh_grants',
  'device_sessions',
  'third_party_grant_families',
  'third_party_refresh_tokens',
  'third_party_rotated_tokens',
  'revocations',
  'revocation_feed_meta',
  'dpop_proofs',
  'backchannel_logout_tokens',
  'backchannel_logout_outbox',
  'pushed_authorization_requests',
  'personal_access_tokens',
  'org_bot_keys',
  'gate_passes',
  'passkey_credentials',
  'browser_sessions',
  'step_ups',
  'device_codes',
  'tickets',
  'webauthn_challenges',
  'workflow_grants',
  'retired_workflow_migrations',
  'session_ingest_runtime_parents',
  'work_sources',
  'sign_in_methods',
  'sign_in_pending_signups',
  'sign_in_signup_ja4',
  'email_codes',
  'email_code_limits',
  'account_user_code_failures',
  'network_user_code_failures',
  'network_email_code_failures',
  'network_email_sign_in_starts',
  'network_email_start_attestations',
  'email_start_play_decode_budget',
  'play_decode_budget',
  'notice_attempts',
  'known_devices',
  'known_networks',
  'sign_ins',
  'third_party_clients',
  'third_party_consents',
  'notices',
  'accounts',
  'secret_crud_confirmations',
];

const CLIENT_METADATA_COLUMNS = [
  'client_name',
  'redirect_uris',
  'document',
  'etag',
  'fetched_at',
  'cache_expires_at',
  'cache_seconds',
];

export const OAUTH_COLUMN_GRANTS: Record<string, { INSERT?: string[]; UPDATE?: string[] }> = {
  authorization_codes: {
    INSERT: [
      'code_hash',
      'client_id',
      'client_kind',
      'account_id',
      'browser_session_id',
      'redirect_uri',
      'resources',
      'scopes',
      'org_id',
      'code_challenge',
      'dpop_jkt',
      'auth_time',
      'amr',
      'expires_at',
      'consent_id',
      'selected_sso_connection',
      'selected_sso_organization',
      'selected_sso_activation',
      'service_account_id',
      'nonce',
      'authorization_details',
      'proven_auth_time',
    ],
    UPDATE: ['status', 'consumed_at', 'grant_id'],
  },
  device_sessions: {
    INSERT: [
      'account_id',
      'client_class',
      'device_label',
      'platform',
      'auth_time',
      'amr',
      'client_ip',
      'asn',
      'country',
      'city',
      'sso_organization_id',
      'provider_issuer',
      'provider_client_id',
      'provider_sid',
      'proven_auth_time',
    ],
    UPDATE: ['last_seen_at'],
  },
  refresh_grants: {
    INSERT: [
      'id',
      'account_id',
      'device_session_id',
      'client_id',
      'client_class',
      'token_hash',
      'dpop_jkt',
      'allowed_scopes',
      'org_id',
      'idle_expires_at',
      'expires_at',
      'parent_grant_id',
      'audit_environment',
      'selected_sso_connection',
      'selected_sso_organization',
      'selected_sso_activation',
    ],
    UPDATE: [
      'last_used_at',
      'idle_expires_at',
      'status',
      'revoked_at',
      'revoke_reason',
      'denied_audited_at',
      'token_hash',
    ],
  },
  third_party_clients: {
    INSERT: ['client_id', ...CLIENT_METADATA_COLUMNS],
    UPDATE: CLIENT_METADATA_COLUMNS,
  },
  third_party_consents: {
    INSERT: [
      'id',
      'account_id',
      'client_id',
      'org_id',
      'scopes',
      'gate_pass_id',
      'selected_sso_activation',
      'service_account_id',
      'resources',
      'requires_review',
    ],
    UPDATE: ['status', 'revoked_at'],
  },
  third_party_grant_families: {
    INSERT: [
      'id',
      'account_id',
      'client_id',
      'consent_id',
      'scopes',
      'org_id',
      'auth_time',
      'amr',
      'expires_at',
      'selected_sso_browser_session_id',
      'selected_sso_connection',
      'selected_sso_organization',
      'sso_organization_id',
      'service_account_id',
      'authorization_details',
      'issuer_browser_session_id',
    ],
    UPDATE: [
      'status',
      'revoked_at',
      'revoke_reason',
      'denied_audited_at',
      'issuer_browser_session_id',
    ],
  },
  third_party_refresh_tokens: {
    INSERT: ['family_id', 'token_hash', 'idle_expires_at'],
    UPDATE: ['token_hash', 'issued_at', 'idle_expires_at'],
  },
  third_party_rotated_tokens: { INSERT: ['token_key', 'family_id', 'family_expires_at'] },
};

export const OAUTH_GUARDED_DELETES = [
  'authorization_codes',
  'third_party_clients',
  'third_party_refresh_tokens',
  'third_party_rotated_tokens',
  'dpop_proofs',
  'backchannel_logout_tokens',
  'pushed_authorization_requests',
];

export const READER_VIEWS = [
  'accounts',
  'browser_sessions',
  'ci_trust_policies',
  'device_sessions',
  'notice_attempts',
  'notices',
  'passkeys',
  'personal_access_tokens',
  'refresh_grants',
  'sign_in_methods',
  'sign_ins',
  'third_party_consents',
];

/** A column each table has, for the refused UPDATE; `status` unless named here. */
export const UPDATE_COLUMN: Partial<Record<string, string>> = {
  third_party_refresh_tokens: 'token_hash',
  third_party_rotated_tokens: 'family_id',
  revocations: 'kind',
  revocation_feed_meta: 'rev',
  dpop_proofs: 'jti',
  backchannel_logout_tokens: 'jti',
  backchannel_logout_outbox: 'client_id',
  pushed_authorization_requests: 'client_id',
  gate_passes: 'account_id',
  personal_access_tokens: 'account_id',
  device_codes: 'device_code_hash',
  refresh_grants: 'id',
  device_sessions: 'platform',
  browser_sessions: 'expires_at',
  tickets: 'expires_at',
  authorization_codes: 'account_id',
  third_party_grant_families: 'account_id',
  webauthn_challenges: 'challenge_hash',
  passkey_credentials: 'name',
  step_ups: 'purpose',
  secret_crud_confirmations: 'nonce',
  sign_in_methods: 'provider',
  sign_in_pending_signups: 'email',
  sign_in_signup_ja4: 'ja4',
  email_codes: 'email_hash',
  email_code_limits: 'email_hash',
  account_user_code_failures: 'account_id',
  network_user_code_failures: 'client_network',
  network_email_code_failures: 'client_network',
  network_email_sign_in_starts: 'client_network',
  network_email_start_attestations: 'client_network',
  email_start_play_decode_budget: 'budget_day',
  play_decode_budget: 'day',
  notice_attempts: 'outcome',
  known_devices: 'device_key',
  known_networks: 'network_key',
  sign_ins: 'new_device',
  notices: 'created_at',
  web_authority_readiness: 'fresh_until',
  session_ingest_runtime_parents: 'expires_at',
  retired_sandbox_sessions: 'retired_at',
  retired_workflow_migrations: 'retired_at',
  work_sources: 'target',
  workflow_grants: 'purpose',
};

export const RETENTION_TABLES = [
  'backchannel_logout_outbox',
  'known_devices',
  'known_networks',
  'notices',
  'revocations',
  'sign_ins',
];
export const AUTHORITY_CREDENTIAL_DELETES = ['sign_in_methods', 'passkey_credentials'];

export const AUTHORITY_COLUMN_GRANTS = {
  accounts: {
    SELECT: ['credential_import_version', 'credential_recovery_required', 'imported_at'],
    INSERT: [
      'id',
      'primary_email',
      'status',
      'blocked_at',
      'status_version',
      'email_version',
      'imported_at',
      'revoked_before',
      'credential_import_version',
    ],
    UPDATE: [
      'id',
      'status',
      'blocked_at',
      'status_version',
      'updated_at',
      'revoked_before',
      'primary_email',
      'email_version',
      'credential_recovery_required',
    ],
  },
  org_bot_keys: { UPDATE: ['flagged_at'] },
  subject_tombstones: {
    SELECT: ['id', 'subject', 'operation', 'reason', 'source_version', 'created_at'],
    INSERT: ['subject', 'operation', 'reason', 'source_version', 'operation_id'],
  },
  authority_holds: {
    SELECT: [
      'predecessor_version',
      'last_version',
      'saved_status',
      'saved_blocked_at',
      'recovery_required',
    ],
    INSERT: [
      'intent_id',
      'subject',
      'predecessor_version',
      'last_version',
      'batch_digest',
      'state',
    ],
    UPDATE: [
      'state',
      'resolved_at',
      'applied_count',
      'saved_status',
      'saved_blocked_at',
      'recovery_required',
    ],
  },
  authority_hold_effects: {
    SELECT: [
      'operation_id',
      'intent_id',
      'position',
      'effect_kind',
      'effect_digest',
      'settled_result',
    ],
    INSERT: ['operation_id', 'intent_id', 'position', 'effect_kind', 'effect_digest'],
    UPDATE: ['settled_result'],
  },
  credential_removal_fences: {
    SELECT: ['subject', 'target_ref', 'effective_ref', 'source_version', 'legacy_class'],
    INSERT: ['subject', 'target_ref', 'effective_ref', 'source_version', 'legacy_class'],
    UPDATE: ['effective_ref', 'source_version', 'legacy_class'],
  },
  pending_mailbox_moves: {
    SELECT: ['subject', 'primary_email', 'source_version'],
    INSERT: ['subject', 'primary_email', 'source_version'],
    UPDATE: ['primary_email', 'source_version'],
  },
  unconfirmed_mailbox_receipts: {
    SELECT: ['operation_id', 'subject', 'effect_digest', 'outcome', 'mailbox_action', 'expires_at'],
    INSERT: ['operation_id', 'subject', 'effect_digest', 'outcome', 'mailbox_action', 'expires_at'],
  },
};

export let db: TestDatabase;
export let todayPartition: string;

export function usePrivilegesDatabase() {
  beforeAll(async () => {
    db = await TestDatabase.create();
    const client = await db.connect();
    try {
      const result = await client.query<{ partition: string }>(
        `SELECT 'audit_events_' ||
                to_char((now() AT TIME ZONE 'UTC')::date, 'YYYYMMDD') AS partition`
      );
      const partition = result.rows[0]?.partition;
      if (partition === undefined) throw new Error('no audit partition for today');
      todayPartition = partition;
    } finally {
      await client.end();
    }
  });
  afterEach(() => db.endConnections());
  afterAll(() => db.drop());
}

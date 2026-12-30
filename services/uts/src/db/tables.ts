import { SECRET_CRUD_APPROVAL_ACTIONS } from '@kilocode/sts-contracts/service-names';
import {
  firstPartyClient,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  SESSION_INGEST_RUNTIME_PARENT_KINDS,
  SessionIngestRootSessionIdSchema,
  UTS_ATTESTATION_TYPES,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_BROWSER_SESSION_ABSOLUTE_SECONDS,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_DEVICE_CODE_LIFETIME_SECONDS,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_KEYLESS_ATTESTATION_TYPES,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_NOTICE_ATTEMPT_OUTCOMES,
  UTS_NOTICE_CHANNELS,
  UTS_NOTICE_DELIVERY_MAX_ROUNDS,
  UTS_NOTICE_DELIVERY_STATES,
  UTS_NOTICE_KINDS,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_PENDING_SIGNUP_LIFETIME_SECONDS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_SCOPES,
  UTS_SIGN_IN_FLOW_LIFETIME_SECONDS,
  UTS_SIGN_IN_PROVIDERS,
  UTS_SIGNUP_JA4_LIFETIME_SECONDS,
  UTS_TICKET_LIFETIME_SECONDS,
  UTS_TICKET_PURPOSES,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  type PgColumn,
  type PgTable,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  accountId,
  audience,
  bigintString,
  bytea,
  clientId,
  countryCode,
  email,
  pkceChallenge,
  scope,
  scopeSet,
  sha256,
  xid8,
} from './column-types';
import type { FeedEntry } from '../revocation/entries';
import {
  ACCOUNT_USER_CODE_MAX_FAILURES,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_START_MAX_LINKS_PER_HOUR,
  EMAIL_START_MAX_SENDS_PER_HOUR,
  EMAIL_START_PLAY_DAILY_BUDGET_DB_MAX,
  NETWORK_COUNTER_DB_MAX,
  NETWORK_EMAIL_CODE_MAX_FAILURES,
  NETWORK_EMAIL_START_MAX_STARTS,
  NETWORK_USER_CODE_MAX_FAILURES,
} from '../signin/rate-limits';
import * as clientLimits from '../third-party/limits';
import {
  THIRD_PARTY_GRANT_FAMILY_LIFETIME_BOUND,
  THIRD_PARTY_REFRESH_IDLE_LIFETIME_BOUND,
} from '../third-party/grant-lifetimes';
import { FIRST_PARTY_REFRESH_LIFETIME_BOUNDS } from '../grants/refresh-lifetimes';
import { SIGN_IN_RETURN_PATH_MAX_LENGTH } from '../signin/return-path';

function daysIntervalBound(days: number) {
  return sql`'${sql.raw(String(days))} days'::interval`;
}

function textLiteral(value: string) {
  return sql`'${sql.raw(value.replaceAll("'", "''"))}'::text`;
}

const rootSessionIdPattern = z.toJSONSchema(SessionIngestRootSessionIdSchema).pattern;
if (typeof rootSessionIdPattern !== 'string') {
  throw new Error('SessionIngestRootSessionIdSchema did not produce a string pattern');
}

function clockIntervalBound(seconds: number) {
  const hours = String(Math.floor(seconds / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
  const secs = String(seconds % 60).padStart(2, '0');
  return sql`'${sql.raw(`${hours}:${minutes}:${secs}`)}'::interval`;
}

export const uts = pgSchema('uts');
export const accountStatus = uts.enum('account_status', ['active', 'blocked']);
export const attestationState = uts.enum('attestation_state', [
  'verifying',
  'attested',
  'refused',
  'exempt',
]);
export const attestationType = uts.enum('attestation_type', UTS_ATTESTATION_TYPES);
export const authMethod = uts.enum('auth_method', [
  'oauth',
  'sso',
  'email_link',
  'email_code',
  'passkey',
  'device_grant',
  'native',
  'access_code',
  'legacy_session',
]);
export const SIGN_UP_METHODS = [
  'oauth',
  'email_code',
  'email_link',
] as const satisfies readonly (typeof authMethod.enumValues)[number][];
export const EMAIL_SIGN_IN_METHODS = [
  'email_code',
  'email_link',
] as const satisfies readonly (typeof authMethod.enumValues)[number][];
export const botKeyStatus = uts.enum('bot_key_status', ['active', 'flagged', 'kept', 'revoked']);
const mobileCatalogClient = firstPartyClient(KILO_MOBILE_CLIENT_ID);
if (mobileCatalogClient?.kind !== 'public_native') {
  throw new Error(`first-party client ${KILO_MOBILE_CLIENT_ID} is not in the contracts catalog`);
}
/** The client class of the mobile app's first-party client, derived from `@kilocode/uts-contracts`. */
export const KILO_MOBILE_CLIENT_CLASS = mobileCatalogClient.clientClass;
export const clientClass = uts.enum('client_class', ['desktop', 'mobile']);
export const clientKind = uts.enum('client_kind', ['first_party', 'third_party']);
export const clientStatus = uts.enum('client_status', ['active', 'blocked']);
export const codeStatus = uts.enum('code_status', ['issued', 'consumed']);
export const credentialStatus = uts.enum('credential_status', ['active', 'revoked']);
export const deviceCodeStatus = uts.enum('device_code_status', [
  'pending',
  'approved',
  'denied',
  'consumed',
]);
export const emailCodeAddress = uts.enum('email_code_address', ['current', 'new']);
export const emailCodeLimitStatus = uts.enum('email_code_limit_status', ['open', 'stopped']);
export const EMAIL_SIGN_IN_PURPOSES = ['sign_in', 'mailbox_recovery'] as const;
export const emailCodePurpose = uts.enum('email_code_purpose', [
  'sign_in',
  'tier_a',
  'mailbox_recovery',
]);
export const emailCodeStatus = uts.enum('email_code_status', ['pending', 'consumed', 'exhausted']);
export const EMAIL_CODE_OPEN_STATUSES = [
  'pending',
  'exhausted',
] as const satisfies readonly (typeof emailCodeStatus.enumValues)[number][];
export const gateCheck = uts.enum('gate_check', [
  'recent_sign_in',
  'passkey',
  'email_code',
  'email_code_new',
]);
export const gatePassStatus = uts.enum('gate_pass_status', ['open', 'consumed']);
export const gateTier = uts.enum('gate_tier', ['a', 'b']);
export const gatedAction = uts.enum('gated_action', [
  'passkey_add',
  'passkey_remove',
  'method_add',
  'method_remove',
  'email_change',
  'pat_create',
  'bot_key_create',
  'ci_policy_create',
  'device_approve',
  'third_party_approve',
  'bot_key_keep',
  'oidc_policy_create',
]);
export const grantStatus = uts.enum('grant_status', ['active', 'revoked']);
export const noticeAttemptOutcome = uts.enum('notice_attempt_outcome', UTS_NOTICE_ATTEMPT_OUTCOMES);
export const noticeChannel = uts.enum('notice_channel', UTS_NOTICE_CHANNELS);
export const noticeDelivery = uts.enum('notice_delivery', UTS_NOTICE_DELIVERY_STATES);
export const noticeKind = uts.enum('notice_kind', UTS_NOTICE_KINDS);
export const revocationKind = uts.enum('revocation_kind', [
  'subject',
  'session',
  'grant',
  'third_party_family',
  'pat',
  'bot_key',
  'sandbox_grant',
  'kid',
  'blocked_account',
  'unblocked_account',
  'workflow_grant',
  'runtime_lease',
]);
export const revokeReason = uts.enum('revoke_reason', [
  'sign_out',
  'user_revoke',
  'admin_revoke',
  'org_admin_revoke',
  'account_blocked',
  'member_removed',
  'credential_change',
  'reuse_detected',
  'session_ended',
  'client_blocked',
  'account_recovery',
  'account_reset',
  'account_deleted',
  'staff_signout',
  'workos_relink',
  'scim_mailbox_move',
  'apple_consent_revoked',
  'staff_api_reset',
  'replaced',
]);
export const sandboxGrantStatus = uts.enum('sandbox_grant_status', ['active', 'ended']);
export const sessionStatus = uts.enum('session_status', ['active', 'revoked']);
export const signInIntent = uts.enum('sign_in_intent', ['sign_in', 'link']);
export const signInProvider = uts.enum('sign_in_provider', UTS_SIGN_IN_PROVIDERS);
export const signInSessionKind = uts.enum('sign_in_session_kind', ['browser', 'device']);
export const stepUpPurpose = uts.enum('step_up_purpose', ['gate', 'admin']);
export const subjectOperation = uts.enum('subject_operation', [
  'revoke',
  'unblock',
  'end_browser_sessions',
  'end_device_sessions',
  'revoke_api_credentials',
  'email_sync',
  'membership_sync',
  'sso_organization_sync',
  'credential_removal_sync',
  'credential_reset_sync',
  'workos_relink_sync',
]);
export const REVOKING_TOMBSTONE_OPERATIONS = [
  'revoke',
  'credential_reset_sync',
  'workos_relink_sync',
] as const satisfies readonly (typeof subjectOperation.enumValues)[number][];
export const ticketPurpose = uts.enum('ticket_purpose', [
  'sign_in',
  ...UTS_TICKET_PURPOSES,
] as const);
export const webauthnCeremony = uts.enum('webauthn_ceremony', [
  'registration',
  'sign_in',
  'step_up',
]);

export const refreshGrantsWidgetRevisionSeq = uts.sequence('refresh_grants_widget_revision_seq', {
  startWith: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
});

export const accounts = uts.table(
  'accounts',
  {
    id: accountId('id').primaryKey().notNull(),
    primaryEmail: email('primary_email').notNull(),
    status: accountStatus()
      .notNull()
      .default(sql`'active'::uts.account_status`),
    blockedAt: timestamp('blocked_at', { withTimezone: true, mode: 'string' }),
    eventVersion: bigintString('event_version')
      .notNull()
      .default(sql`0`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    signInDeniedAuditedAt: timestamp('sign_in_denied_audited_at', {
      withTimezone: true,
      mode: 'string',
    }),
    importedAt: timestamp('imported_at', { withTimezone: true, mode: 'string' }),
    revokedBefore: timestamp('revoked_before', { withTimezone: true, mode: 'string' }),
    statusVersion: bigintString('status_version')
      .notNull()
      .default(sql`0`),
    emailVersion: bigintString('email_version')
      .notNull()
      .default(sql`0`),
    credentialImportVersion: bigintString('credential_import_version'),
    credentialRecoveryRequired: boolean('credential_recovery_required')
      .notNull()
      .default(sql`false`),
  },
  table => [
    index('accounts_primary_email_idx').using('btree', table.primaryEmail),
    uniqueIndex('accounts_normalized_primary_email_key')
      .on(sql`lower(btrim((primary_email)::text))`)
      .where(
        sql`(status = ANY (ARRAY['active'::uts.account_status, 'blocked'::uts.account_status]))`
      ),
    check('accounts_event_version_check', sql`(event_version >= 0)`),
    check(
      'accounts_status_shape',
      sql`((status = 'blocked'::uts.account_status) = (blocked_at IS NOT NULL))`
    ),
    check(
      'accounts_status_version_check',
      sql`((status_version >= 0) AND (status_version <= '9007199254740991'::bigint))`
    ),
    check(
      'accounts_email_version_check',
      sql`((email_version >= 0) AND (email_version <= '9007199254740991'::bigint))`
    ),
    check(
      'accounts_credential_import_version_check',
      sql`((credential_import_version >= 0) AND (credential_import_version <= '9007199254740991'::bigint))`
    ),
    check(
      'credential_recovery_stays_blocked',
      sql`((NOT credential_recovery_required) OR (status = 'blocked'::uts.account_status))`
    ),
  ]
);

export const webAccountMirrors = uts.table(
  'web_account_mirrors',
  {
    subject: text().primaryKey(),
    sourceVersion: bigintString('source_version').notNull(),
    snapshotHash: bytea('snapshot_hash').notNull(),
    deleted: boolean().notNull(),
    feedEntries: jsonb('feed_entries')
      .$type<FeedEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
  },
  () => [
    check(
      'web_account_mirrors_subject_check',
      sql`((length(subject) >= 1) AND (length(subject) <= 255))`
    ),
    check(
      'web_account_mirrors_version_check',
      sql`((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))`
    ),
    check('web_account_mirrors_hash_check', sql`(octet_length(snapshot_hash) = 32)`),
  ]
);

export const webInvalidationFloors = uts.table(
  'web_invalidation_floors',
  {
    subject: text().primaryKey(),
    sourceVersion: bigintString('source_version').notNull(),
    operationId: uuid('operation_id').notNull(),
  },
  () => [
    check(
      'web_invalidation_floors_version_check',
      sql`((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))`
    ),
  ]
);

export const signInMethods = uts.table(
  'sign_in_methods',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    provider: signInProvider().notNull(),
    providerSubject: text('provider_subject').notNull(),
    verifiedEmail: email('verified_email'),
    addedAt: timestamp('added_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    gatePassId: uuid('gate_pass_id'),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .generatedAlwaysAs(sql`'method_add'::uts.gated_action`),
    legacyCredentialRef: sha256('legacy_credential_ref'),
    providerFlowHash: sha256('provider_flow_hash'),
    emailCodeId: uuid('email_code_id'),
    // Added last so the declaration order is the catalog's own (ALTER TABLE appends a column).
    workosConnectionId: text('workos_connection_id'),
  },
  table => [
    index('sign_in_methods_account_idx').using('btree', table.accountId),
    index('sign_in_methods_provider_verified_email_idx')
      .using('btree', table.provider, table.verifiedEmail)
      .where(sql`(verified_email IS NOT NULL)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'sign_in_methods_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId, table.accountId, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'sign_in_methods_gate_pass_fkey',
    }),
    unique('sign_in_methods_provider_subject_key').on(table.provider, table.providerSubject),
    unique('sign_in_methods_gate_pass_key').on(table.gatePassId),
    unique('sign_in_methods_provider_flow_key').on(table.providerFlowHash),
    unique('sign_in_methods_email_code_key').on(table.emailCodeId),
    check(
      'sign_in_methods_provider_subject_check',
      sql`((length(provider_subject) >= 1) AND (length(provider_subject) <= 512))`
    ),
    check(
      'sign_in_methods_sso_shape',
      sql`((provider = 'workos'::uts.sign_in_provider) = (workos_connection_id IS NOT NULL))`
    ),
    check(
      'sign_in_methods_workos_id_check',
      sql`((workos_connection_id IS NULL) OR ((length(workos_connection_id) >= 1) AND (length(workos_connection_id) <= 255)))`
    ),
  ]
);

export const accountImportReceipts = uts.table(
  'account_import_receipts',
  {
    accountId: text('account_id').notNull(),
    provider: signInProvider().notNull(),
    providerSubject: text('provider_subject').notNull(),
    xid: xid8().notNull(),
  },
  table => [
    primaryKey({ columns: [table.accountId, table.provider, table.providerSubject] }),
    foreignKey({
      columns: [table.provider, table.providerSubject],
      foreignColumns: [signInMethods.provider, signInMethods.providerSubject],
      name: 'account_import_receipts_method_fkey',
    }).onDelete('cascade'),
    index('account_import_receipts_provider_subject_idx').using(
      'btree',
      table.provider,
      table.providerSubject
    ),
  ]
);

export const deviceSessions = uts.table(
  'device_sessions',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    clientClass: clientClass('client_class').notNull(),
    deviceLabel: text('device_label').notNull(),
    platform: text().notNull(),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }).notNull(),
    amr: authMethod('amr').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    clientIp: inet('client_ip'),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    status: sessionStatus()
      .notNull()
      .default(sql`'active'::uts.session_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: revokeReason('revoke_reason'),
    /**
     * The WorkOS organization the SSO sign-in that created this session proved, in the same text
     * form as `browser_sessions.sso_organization_id`. Null for a sign-in without SSO.
     */
    ssoOrganizationId: text('sso_organization_id'),
    /** Upstream OIDC session binding inherited from the originating browser session (Back-Channel Logout). */
    providerIssuer: text('provider_issuer'),
    providerClientId: text('provider_client_id'),
    providerSid: text('provider_sid'),
    /** The approving browser session's `proven_auth_time`: the Tier B gate reads it. */
    provenAuthTime: timestamp('proven_auth_time', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('device_sessions_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'active'::uts.session_status)`),
    index('device_sessions_provider_sid_idx')
      .using('btree', table.providerIssuer, table.providerClientId, table.providerSid)
      .where(sql`((status = 'active'::uts.session_status) AND (provider_sid IS NOT NULL))`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'device_sessions_account_id_fkey',
    }).onDelete('cascade'),
    check(
      'device_sessions_device_label_check',
      sql`((length(device_label) >= 1) AND (length(device_label) <= 128))`
    ),
    check(
      'device_sessions_platform_check',
      sql`((length(platform) >= 1) AND (length(platform) <= 64))`
    ),
    check(
      'device_sessions_amr_check',
      sql`(((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))`
    ),
    check('device_sessions_asn_check', sql`(asn > 0)`),
    check('device_sessions_city_check', sql`(length(city) <= 128)`),
    check(
      'device_sessions_status_shape',
      sql`(((status = 'active'::uts.session_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.session_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))`
    ),
    check(
      'device_sessions_provider_sid_shape',
      sql`((num_nonnulls(provider_issuer, provider_client_id, provider_sid) = ANY (ARRAY[0, 3])) AND ((provider_issuer IS NULL) OR ((length(provider_issuer) >= 1) AND (length(provider_issuer) <= 2048))) AND ((provider_client_id IS NULL) OR ((length(provider_client_id) >= 1) AND (length(provider_client_id) <= 512))) AND ((provider_sid IS NULL) OR ((length(provider_sid) >= 1) AND (length(provider_sid) <= 512))))`
    ),
  ]
);

export const gatePasses = uts.table(
  'gate_passes',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    browserSessionId: uuid('browser_session_id'),
    deviceSessionId: uuid('device_session_id'),
    tier: gateTier().notNull(),
    action: gatedAction().notNull(),
    satisfiedBy: gateCheck('satisfied_by').array().notNull(),
    passedAt: timestamp('passed_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: gatePassStatus()
      .notNull()
      .default(sql`'open'::uts.gate_pass_status`),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    emailProofId: uuid('email_proof_id'),
  },
  table => [
    index('gate_passes_account_idx').using('btree', table.accountId, table.passedAt),
    index('gate_passes_browser_session_idx')
      .using('btree', table.browserSessionId)
      .where(sql`(browser_session_id IS NOT NULL)`),
    index('gate_passes_open_session_action_idx')
      .using('btree', table.browserSessionId, table.accountId, table.action, table.passedAt)
      .where(sql`((status = 'open'::uts.gate_pass_status) AND (browser_session_id IS NOT NULL))`),
    index('gate_passes_device_session_idx')
      .using('btree', table.deviceSessionId)
      .where(sql`(device_session_id IS NOT NULL)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'gate_passes_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'gate_passes_browser_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessions.id],
      name: 'gate_passes_device_session_id_fkey',
    }).onDelete('cascade'),
    unique('gate_passes_account_action_key').on(table.id, table.accountId, table.action),
    unique('gate_passes_email_proof_key').on(table.emailProofId),
    check(
      'gate_passes_lifetime',
      sql`((expires_at > passed_at) AND (expires_at <= (passed_at + ${clockIntervalBound(UTS_BROWSER_REAUTH_MAX_AGE_SECONDS)})))`
    ),
    check(
      'gate_passes_satisfied_by_check',
      sql`(array_position(satisfied_by, NULL::uts.gate_check) IS NULL)`
    ),
    check(
      'gate_passes_one_session',
      sql`(num_nonnulls(browser_session_id, device_session_id) = 1)`
    ),
    check(
      'gate_passes_tier_action',
      sql`((tier = 'a'::uts.gate_tier) = (action = ANY (ARRAY['passkey_add'::uts.gated_action, 'passkey_remove'::uts.gated_action, 'method_add'::uts.gated_action, 'method_remove'::uts.gated_action, 'email_change'::uts.gated_action])))`
    ),
    check(
      'gate_passes_requirement',
      sql`
CASE tier
    WHEN 'a'::uts.gate_tier THEN ((satisfied_by @> ARRAY['recent_sign_in'::uts.gate_check, 'email_code'::uts.gate_check]) AND ((action <> 'email_change'::uts.gated_action) OR (satisfied_by @> ARRAY['email_code_new'::uts.gate_check])))
    ELSE (satisfied_by && ARRAY['recent_sign_in'::uts.gate_check, 'passkey'::uts.gate_check])
END`
    ),
    check(
      'gate_passes_status_shape',
      sql`((status = 'consumed'::uts.gate_pass_status) = (consumed_at IS NOT NULL))`
    ),
  ]
);

export const stepUps = uts.table(
  'step_ups',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    browserSessionId: uuid('browser_session_id'),
    deviceSessionId: uuid('device_session_id'),
    purpose: stepUpPurpose().notNull(),
    passkeyCredentialId: uuid('passkey_credential_id').notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    ssoAuthTime: timestamp('sso_auth_time', { withTimezone: true, mode: 'string' }),
    clientIp: inet('client_ip'),
    challengeHash: sha256('challenge_hash'),
  },
  table => [
    unique('step_ups_challenge_hash_key').on(table.challengeHash),
    index('step_ups_account_idx').using('btree', table.accountId, table.completedAt),
    index('step_ups_browser_session_idx')
      .using('btree', table.browserSessionId)
      .where(sql`(browser_session_id IS NOT NULL)`),
    index('step_ups_device_session_idx')
      .using('btree', table.deviceSessionId)
      .where(sql`(device_session_id IS NOT NULL)`),
    index('step_ups_passkey_credential_idx').using('btree', table.passkeyCredentialId),
    index('step_ups_expires_idx').using('btree', table.expiresAt),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'step_ups_browser_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessions.id],
      name: 'step_ups_device_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.passkeyCredentialId],
      foreignColumns: [passkeyCredentials.id],
      name: 'step_ups_passkey_credential_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'step_ups_account_id_fkey',
    }).onDelete('cascade'),
    check('step_ups_one_session', sql`(num_nonnulls(browser_session_id, device_session_id) = 1)`),
    check(
      'step_ups_lifetime',
      sql`((expires_at > completed_at) AND (expires_at <= (completed_at + ${clockIntervalBound(UTS_BROWSER_REAUTH_MAX_AGE_SECONDS)})))`
    ),
    check(
      'step_ups_purpose_shape',
      sql`
CASE purpose
    WHEN 'admin'::uts.step_up_purpose THEN ((browser_session_id IS NOT NULL) AND (client_ip IS NOT NULL) AND (sso_auth_time IS NOT NULL) AND (sso_auth_time > (completed_at - '12:00:00'::interval)) AND (sso_auth_time <= completed_at))
    ELSE ((sso_auth_time IS NULL) AND (client_ip IS NULL))
END`
    ),
  ]
);

/** One secret-CRUD approval confirmation: the operator's UTS-origin WebAuthn decision. */
export const secretCrudConfirmations = uts.table(
  'secret_crud_confirmations',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    browserSessionId: uuid('browser_session_id').notNull(),
    action: text('action').notNull(),
    requestId: uuid('request_id').notNull(),
    nonce: text('nonce').notNull(),
    target: text('target').notNull(),
    challengeHash: sha256('challenge_hash').notNull(),
    confirmationCodeHash: sha256('confirmation_code_hash'),
    status: text('status')
      .notNull()
      .default(sql`'pending'::text`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    unique('secret_crud_confirmations_challenge_hash_key').on(table.challengeHash),
    unique('secret_crud_confirmations_code_hash_key').on(table.confirmationCodeHash),
    index('secret_crud_confirmations_expires_idx').using('btree', table.expiresAt),
    index('secret_crud_confirmations_browser_session_idx').using('btree', table.browserSessionId),
    index('secret_crud_confirmations_account_idx').using('btree', table.accountId),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'secret_crud_confirmations_browser_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'secret_crud_confirmations_account_id_fkey',
    }).onDelete('cascade'),
    check(
      'secret_crud_confirmations_action_shape',
      sql`(action = ANY (ARRAY[${sql.join(
        SECRET_CRUD_APPROVAL_ACTIONS.map(action => textLiteral(action)),
        sql`, `
      )}]))`
    ),
    check(
      'secret_crud_confirmations_status_shape',
      sql`(((status = 'pending'::text) AND (confirmation_code_hash IS NULL) AND (consumed_at IS NULL)) OR ((status = 'confirmed'::text) AND (confirmation_code_hash IS NOT NULL) AND (consumed_at IS NULL)) OR ((status = 'redeemed'::text) AND (confirmation_code_hash IS NOT NULL) AND (consumed_at IS NOT NULL)))`
    ),
    check(
      'secret_crud_confirmations_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + '00:05:00'::interval)))`
    ),
  ]
);

export const thirdPartyClients = uts.table(
  'third_party_clients',
  {
    clientId: clientId('client_id').primaryKey().notNull(),
    clientName: text('client_name').notNull(),
    redirectUris: text('redirect_uris').array().notNull(),
    document: jsonb().notNull(),
    etag: text(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'string' }).notNull(),
    cacheExpiresAt: timestamp('cache_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: clientStatus()
      .notNull()
      .default(sql`'active'::uts.client_status`),
    cacheSeconds: integer('cache_seconds').notNull().default(3600),
  },
  table => [
    index('third_party_clients_blocked_idx')
      .using('btree', table.clientId)
      .where(sql`(status = 'blocked'::uts.client_status)`),
    index('third_party_clients_stale_idx')
      .using('btree', table.cacheExpiresAt)
      .where(sql`(status = 'active'::uts.client_status)`),
    check(
      'third_party_clients_client_id_check',
      sql`((client_id)::text ~ ${sql.raw(`'${clientLimits.THIRD_PARTY_CLIENT_ID_PATTERN_SOURCE}'`)}::text)`
    ),
    check(
      'third_party_clients_client_name_check',
      sql`((length(client_name) >= 1) AND (length(client_name) <= ${sql.raw(String(clientLimits.THIRD_PARTY_CLIENT_NAME_MAX_LENGTH))}))`
    ),
    check(
      'third_party_clients_redirect_uris_check',
      sql`((cardinality(redirect_uris) <= ${sql.raw(String(clientLimits.THIRD_PARTY_REDIRECT_URIS_MAX_COUNT))}) AND (array_position(redirect_uris, NULL::text) IS NULL) AND ((cardinality(redirect_uris) >= 1) OR ((document @> '{"grant_types": ["urn:ietf:params:oauth:grant-type:device_code"]}'::jsonb) AND (NOT (document @> '{"grant_types": ["authorization_code"]}'::jsonb)))))`
    ),
    check(
      'third_party_clients_document_check',
      sql`((jsonb_typeof(document) = 'object'::text) AND (octet_length((document)::text) <= ${sql.raw(String(clientLimits.THIRD_PARTY_CLIENT_DOCUMENT_MAX_BYTES))}))`
    ),
    check(
      'third_party_clients_etag_check',
      sql`(length(etag) <= ${sql.raw(String(clientLimits.ETAG_MAX))})`
    ),
    check('third_party_clients_cache_window', sql`(cache_expires_at >= fetched_at)`),
    check(
      'third_party_clients_cache_seconds_check',
      sql`((cache_seconds >= ${sql.raw(String(clientLimits.CACHE_MIN))}) AND (cache_seconds <= ${sql.raw(String(clientLimits.CACHE_MAX))}))`
    ),
  ]
);

export const thirdPartyConsents = uts.table(
  'third_party_consents',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    clientId: clientId('client_id').notNull(),
    orgId: uuid('org_id'),
    scopes: scopeSet('scopes').notNull(),
    gatePassId: uuid('gate_pass_id').notNull(),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .generatedAlwaysAs(sql`'third_party_approve'::uts.gated_action`),
    grantedAt: timestamp('granted_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    status: credentialStatus()
      .notNull()
      .default(sql`'active'::uts.credential_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    selectedSsoActivation: uuid('selected_sso_activation'),
    serviceAccountId: text('service_account_id'),
    /**
     * The RFC 8707 resources the consent was given for (CIMD section 10.12): canonical, unique and
     * in ascending byte order. Null for a consent that named no resource, and for device codes.
     */
    resources: text('resources').array(),
    /**
     * A consent given for a request with RFC 9396 `authorization_details`: it approved that
     * request only, so it never approves a later request without the user reviewing it again.
     */
    requiresReview: boolean('requires_review').notNull().default(false),
  },
  table => [
    check(
      'third_party_consents_service_account_id_check',
      sql`((service_account_id IS NULL) OR ((length(service_account_id) >= 1) AND (length(service_account_id) <= 128) AND (service_account_id ~~ 'bot-sa-%'::text)))`
    ),
    check(
      'third_party_consents_resources_valid',
      sql`((resources IS NULL) OR uts.is_resource_set(resources))`
    ),
    index('third_party_consents_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'active'::uts.credential_status)`),
    index('third_party_consents_account_granted_idx')
      .using('btree', table.accountId, table.grantedAt.desc().nullsLast(), table.id)
      .where(sql`(status = 'active'::uts.credential_status)`),
    // third_party_consents_active_key uses NULLS NOT DISTINCT (custom SQL) over account_id,
    // client_id, org_id, scopes, selected_sso_activation, service_account_id and resources.
    index('third_party_consents_client_idx').using('btree', table.clientId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'third_party_consents_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.clientId],
      foreignColumns: [thirdPartyClients.clientId],
      name: 'third_party_consents_client_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId, table.accountId, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'third_party_consents_gate_pass_fkey',
    }),
    unique('third_party_consents_gate_pass_key').on(table.gatePassId),
    check(
      'third_party_consents_status_shape',
      sql`((status = 'revoked'::uts.credential_status) = (revoked_at IS NOT NULL))`
    ),
    check(
      'third_party_consent_selected_sso_shape',
      sql`CASE
    WHEN (${textLiteral(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)} = ANY ((scopes)::text[])) THEN ((org_id IS NOT NULL) AND (selected_sso_activation IS NOT NULL) AND ((scopes)::text[] = ARRAY[${textLiteral(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)}]))
    ELSE (selected_sso_activation IS NULL)
END`
    ),
  ]
);

export const refreshGrants = uts.table(
  'refresh_grants',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    deviceSessionId: uuid('device_session_id').notNull(),
    clientId: clientId('client_id').notNull(),
    clientClass: clientClass('client_class').notNull(),
    tokenHash: sha256('token_hash').notNull(),
    dpopJkt: sha256('dpop_jkt').notNull(),
    allowedScopes: scopeSet('allowed_scopes').notNull(),
    orgId: uuid('org_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: grantStatus()
      .notNull()
      .default(sql`'active'::uts.grant_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: revokeReason('revoke_reason'),
    deniedAuditedAt: timestamp('denied_audited_at', { withTimezone: true, mode: 'string' }),
    parentGrantId: uuid('parent_grant_id'),
    auditEnvironment: text('audit_environment'),
    widgetRevision: bigintString('widget_revision').default(
      sql`nextval('uts.refresh_grants_widget_revision_seq'::regclass)`
    ),
    selectedSsoConnection: text('selected_sso_connection'),
    selectedSsoOrganization: text('selected_sso_organization'),
    selectedSsoActivation: uuid('selected_sso_activation'),
  },
  table => [
    index('refresh_grants_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'active'::uts.grant_status)`),
    index('refresh_grants_account_revoked_idx')
      .using('btree', table.accountId, table.revokedAt.desc().nullsFirst())
      .where(sql`(revoked_at IS NOT NULL)`),
    index('refresh_grants_account_revoked_status_idx')
      .using('btree', table.accountId, table.clientId, table.revokedAt)
      .where(sql`(status = 'revoked'::uts.grant_status)`),
    index('refresh_grants_device_session_idx').using('btree', table.deviceSessionId),
    uniqueIndex('refresh_grants_live_widget_key')
      .using('btree', table.parentGrantId)
      .where(sql`((parent_grant_id IS NOT NULL) AND (status = 'active'::uts.grant_status))`),
    index('refresh_grants_org_idx')
      .using('btree', table.orgId, table.accountId)
      .where(sql`((org_id IS NOT NULL) AND (status = 'active'::uts.grant_status))`),
    index('refresh_grants_parent_created_idx')
      .using('btree', table.parentGrantId, table.createdAt)
      .where(sql`(parent_grant_id IS NOT NULL)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'refresh_grants_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessions.id],
      name: 'refresh_grants_device_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.parentGrantId],
      foreignColumns: [table.id],
      name: 'refresh_grants_parent_grant_id_fkey',
    }).onDelete('cascade'),
    unique('refresh_grants_token_hash_key').on(table.tokenHash),
    check(
      'refresh_grants_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at +
CASE client_class
    WHEN 'desktop'::uts.client_class THEN ${FIRST_PARTY_REFRESH_LIFETIME_BOUNDS.desktop.absolute}
    ELSE ${FIRST_PARTY_REFRESH_LIFETIME_BOUNDS.mobile.absolute}
END)) AND (idle_expires_at <= expires_at) AND (idle_expires_at <= (last_used_at +
CASE client_class
    WHEN 'desktop'::uts.client_class THEN ${FIRST_PARTY_REFRESH_LIFETIME_BOUNDS.desktop.idle}
    ELSE ${FIRST_PARTY_REFRESH_LIFETIME_BOUNDS.mobile.idle}
END)))`
    ),
    check(
      'refresh_grants_status_shape',
      sql`(((status = 'active'::uts.grant_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.grant_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))`
    ),
    check(
      'refresh_grants_audit_environment_check',
      sql`(audit_environment = ANY (ARRAY['development'::text, 'staging'::text, 'production'::text]))`
    ),
    check(
      'refresh_grants_widget_shape',
      sql`(((parent_grant_id IS NULL) = (audit_environment IS NULL)) AND ((parent_grant_id IS NULL) OR ((parent_grant_id <> id) AND (client_class = ${sql.raw(`'${KILO_MOBILE_CLIENT_CLASS}'`)}::uts.client_class) AND ((allowed_scopes)::text[] = ARRAY[${sql.raw(`'${KILO_API_HOME_WIDGET_SCOPE}'`)}::text]))))`
    ),
    check(
      'refresh_grants_selected_sso_shape',
      sql`(num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = ANY (ARRAY[0, 3]))`
    ),
  ]
);

export const thirdPartyGrantFamilies = uts.table(
  'third_party_grant_families',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    clientId: clientId('client_id').notNull(),
    consentId: uuid('consent_id').notNull(),
    scopes: scopeSet('scopes').notNull(),
    orgId: uuid('org_id'),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }).notNull(),
    amr: authMethod('amr').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: grantStatus()
      .notNull()
      .default(sql`'active'::uts.grant_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: revokeReason('revoke_reason'),
    deniedAuditedAt: timestamp('denied_audited_at', { withTimezone: true, mode: 'string' }),
    selectedSsoBrowserSessionId: uuid('selected_sso_browser_session_id'),
    selectedSsoConnection: text('selected_sso_connection'),
    selectedSsoOrganization: text('selected_sso_organization'),
    /** The WorkOS organization the SSO sign-in behind this grant proved; not the selected one. */
    ssoOrganizationId: text('sso_organization_id'),
    serviceAccountId: text('service_account_id'),
    /** The RFC 9396 details the user approved with the code (`UtsAuthorizationDetailsSchema`). */
    authorizationDetails: jsonb('authorization_details'),
    /** The issuer browser session that authorized this grant family (for OIDC Back-Channel Logout). */
    issuerBrowserSessionId: uuid('issuer_browser_session_id'),
  },
  table => [
    check(
      'third_party_grant_families_service_account_id_check',
      sql`((service_account_id IS NULL) OR ((length(service_account_id) >= 1) AND (length(service_account_id) <= 128) AND (service_account_id ~~ 'bot-sa-%'::text)))`
    ),
    check(
      'third_party_grant_families_authorization_details_check',
      sql`((authorization_details IS NULL) OR ((jsonb_typeof(authorization_details) = 'array'::text) AND (octet_length((authorization_details)::text) <= 4096)))`
    ),
    index('third_party_grant_families_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'active'::uts.grant_status)`),
    index('third_party_grant_families_account_revoked_idx')
      .using('btree', table.accountId, table.revokedAt.desc().nullsFirst())
      .where(sql`(revoked_at IS NOT NULL)`),
    index('third_party_grant_families_client_idx')
      .using('btree', table.clientId)
      .where(sql`(status = 'active'::uts.grant_status)`),
    index('third_party_grant_families_client_id_idx').using('btree', table.clientId),
    index('third_party_grant_families_consent_idx').using('btree', table.consentId),
    index('third_party_grant_families_expires_idx').using('btree', table.expiresAt),
    index('third_party_grant_families_issuer_browser_session_idx')
      .using('btree', table.issuerBrowserSessionId)
      .where(sql`(issuer_browser_session_id IS NOT NULL)`),
    index('third_party_grant_families_revoked_idx')
      .using('btree', table.id)
      .where(sql`(status = 'revoked'::uts.grant_status)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'third_party_grant_families_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.clientId],
      foreignColumns: [thirdPartyClients.clientId],
      name: 'third_party_grant_families_client_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.consentId],
      foreignColumns: [thirdPartyConsents.id],
      name: 'third_party_grant_families_consent_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.issuerBrowserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'third_party_grant_families_issuer_browser_session_id_fkey',
    }).onDelete('set null'),
    check(
      'third_party_grant_families_amr_check',
      sql`(((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))`
    ),
    check(
      'third_party_grant_families_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${THIRD_PARTY_GRANT_FAMILY_LIFETIME_BOUND})))`
    ),
    check(
      'third_party_grant_families_status_shape',
      sql`(((status = 'active'::uts.grant_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.grant_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))`
    ),
    check(
      'third_party_selected_sso_shape',
      sql`(num_nulls(selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization) = ANY (ARRAY[0, 3]))`
    ),
  ]
);

export const personalAccessTokens = uts.table(
  'personal_access_tokens',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    name: text().notNull(),
    tokenHash: sha256('token_hash').notNull(),
    lastFour: text('last_four').notNull(),
    audience: audience('audience').notNull(),
    scope: scope('scope').notNull(),
    orgId: uuid('org_id'),
    gatePassId: uuid('gate_pass_id').notNull(),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .generatedAlwaysAs(sql`'pat_create'::uts.gated_action`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    lastUsedIp: inet('last_used_ip'),
    lastUsedAsn: integer('last_used_asn'),
    lastUsedCountry: countryCode('last_used_country'),
    status: credentialStatus()
      .notNull()
      .default(sql`'active'::uts.credential_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: revokeReason('revoke_reason'),
    scopes: text('scopes').array(),
    ssoOrganizationId: text('sso_organization_id'),
    ssoConnectionId: text('sso_connection_id'),
  },
  table => [
    index('personal_access_tokens_account_created_idx').using(
      'btree',
      table.accountId,
      table.createdAt
    ),
    index('personal_access_tokens_account_expires_active_idx')
      .using('btree', table.accountId, table.expiresAt)
      .where(sql`(status = 'active'::uts.credential_status)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'personal_access_tokens_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId, table.accountId, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'personal_access_tokens_gate_pass_fkey',
    }),
    unique('personal_access_tokens_token_hash_key').on(table.tokenHash),
    unique('personal_access_tokens_gate_pass_key').on(table.gatePassId),
    check(
      'personal_access_tokens_name_check',
      sql`((length(name) >= 1) AND (length(name) <= 100))`
    ),
    check('personal_access_tokens_last_four_check', sql`(last_four ~ '^[A-Za-z0-9_-]{4}$'::text)`),
    check('personal_access_tokens_last_used_asn_check', sql`(last_used_asn > 0)`),
    check(
      'personal_access_tokens_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${daysIntervalBound(UTS_CREDENTIAL_MAX_LIFETIME_DAYS)})))`
    ),
    check(
      'personal_access_tokens_status_shape',
      sql`(((status = 'active'::uts.credential_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.credential_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))`
    ),
    check(
      'personal_access_tokens_scopes_valid',
      sql`((scopes IS NULL) OR uts.is_scope_set(scopes))`
    ),
    check(
      'personal_access_tokens_scope_in_scopes',
      sql`((scopes IS NULL) OR ((scope)::text = ANY (scopes)))`
    ),
    check(
      'personal_access_tokens_sso_shape',
      sql`(((sso_organization_id IS NULL) AND (sso_connection_id IS NULL)) OR ((sso_organization_id IS NOT NULL) AND (sso_connection_id IS NOT NULL)))`
    ),
  ]
);

export const emailCodes = uts.table(
  'email_codes',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    purpose: emailCodePurpose().notNull(),
    emailHash: sha256('email_hash').notNull(),
    accountId: accountId('account_id'),
    codeHash: sha256('code_hash'),
    attempts: smallint()
      .notNull()
      .default(sql`0`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: emailCodeStatus()
      .notNull()
      .default(sql`'pending'::uts.email_code_status`),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    address: emailCodeAddress(),
    email: email('email'),
    linkHash: sha256('link_hash'),
    returnTo: text('return_to'),
    binderHash: sha256('binder_hash'),
    turnstilePassed: boolean('turnstile_passed').notNull().default(false),
    mailboxRecovery: text('mailbox_recovery'),
  },
  table => [
    index('email_codes_expires_idx').using('btree', table.expiresAt),
    index('email_codes_sign_in_expires_idx')
      .using('btree', table.expiresAt)
      .where(
        sql`(purpose = ANY (ARRAY['sign_in'::uts.email_code_purpose, 'mailbox_recovery'::uts.email_code_purpose]))`
      ),
    index('email_codes_lookup_idx')
      .using('btree', table.emailHash, table.purpose, table.createdAt)
      .where(sql`(status = 'pending'::uts.email_code_status)`),
    index('email_codes_email_hash_purpose_created_idx').using(
      'btree',
      table.emailHash,
      table.purpose,
      table.createdAt.desc().nullsFirst()
    ),
    index('email_codes_open_sign_in_email_idx')
      .using('btree', table.email)
      .where(
        sql`((purpose = ANY (ARRAY['sign_in'::uts.email_code_purpose, 'mailbox_recovery'::uts.email_code_purpose])) AND (status = ANY (ARRAY['pending'::uts.email_code_status, 'exhausted'::uts.email_code_status])))`
      ),
    index('email_codes_account_idx')
      .using('btree', table.accountId)
      .where(sql`(account_id IS NOT NULL)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'email_codes_account_id_fkey',
    }).onDelete('cascade'),
    unique('email_codes_link_hash_key').on(table.linkHash),
    check(
      'email_codes_attempts_check',
      sql`((attempts >= 0) AND (attempts <= ${sql.raw(String(EMAIL_CODE_MAX_ATTEMPTS))}))`
    ),
    check(
      'email_codes_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS)})))`
    ),
    check(
      'email_codes_account_shape',
      sql`((purpose <> 'tier_a'::uts.email_code_purpose) OR (account_id IS NOT NULL))`
    ),
    check(
      'email_codes_status_shape',
      sql`
CASE status
    WHEN 'pending'::uts.email_code_status THEN ((attempts < ${sql.raw(String(EMAIL_CODE_MAX_ATTEMPTS))}) AND (consumed_at IS NULL))
    WHEN 'consumed'::uts.email_code_status THEN (consumed_at IS NOT NULL)
    ELSE ((attempts = ${sql.raw(String(EMAIL_CODE_MAX_ATTEMPTS))}) AND (consumed_at IS NULL))
END`
    ),
    check(
      'email_codes_address_shape',
      sql`((purpose = 'tier_a'::uts.email_code_purpose) = (address IS NOT NULL))`
    ),
    check(
      'email_codes_return_to_check',
      sql`((length(return_to) <= ${sql.raw(String(SIGN_IN_RETURN_PATH_MAX_LENGTH))}) AND (return_to ~ '^/([^/\\\\]|$)'::text))`
    ),
    check(
      'email_codes_purpose_shape',
      sql`
CASE purpose
    WHEN 'tier_a'::uts.email_code_purpose THEN ((email IS NULL) AND (link_hash IS NULL) AND (return_to IS NULL) AND (binder_hash IS NULL) AND (code_hash IS NOT NULL))
    ELSE ((email IS NOT NULL) AND (link_hash IS NOT NULL) AND (return_to IS NOT NULL) AND (binder_hash IS NOT NULL))
END`
    ),
    check(
      'email_codes_mailbox_recovery_shape',
      sql`((purpose = 'mailbox_recovery'::uts.email_code_purpose) = (mailbox_recovery IS NOT NULL))`
    ),
  ]
);

export const orgBotKeys = uts.table(
  'org_bot_keys',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    createdBy: accountId('created_by').notNull(),
    name: text().notNull(),
    tokenHash: sha256('token_hash').notNull(),
    lastFour: text('last_four').notNull(),
    audience: audience('audience').notNull(),
    scope: scope('scope').notNull(),
    gatePassId: uuid('gate_pass_id'),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .default(sql`'bot_key_create'::uts.gated_action`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    status: botKeyStatus()
      .notNull()
      .default(sql`'active'::uts.bot_key_status`),
    flaggedAt: timestamp('flagged_at', { withTimezone: true, mode: 'string' }),
    keptBy: accountId('kept_by'),
    keptAt: timestamp('kept_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokedBy: accountId('revoked_by'),
    botUserId: text('bot_user_id'),
  },
  table => [
    index('org_bot_keys_active_creator_idx')
      .using('btree', table.createdBy)
      .where(sql`(status = 'active'::uts.bot_key_status)`),
    index('org_bot_keys_creator_idx')
      .using('btree', table.orgId, table.createdBy)
      .where(sql`(status = ANY (ARRAY['active'::uts.bot_key_status, 'kept'::uts.bot_key_status]))`),
    index('org_bot_keys_creator_org_idx')
      .using('btree', table.createdBy, table.orgId)
      .where(sql`(status = ANY (ARRAY['active'::uts.bot_key_status, 'kept'::uts.bot_key_status]))`),
    index('org_bot_keys_org_created_idx').using('btree', table.orgId, table.createdAt),
    index('org_bot_keys_org_expires_live_idx')
      .using('btree', table.orgId, table.expiresAt)
      .where(sql`(status <> 'revoked'::uts.bot_key_status)`),
    // org_bot_keys_gate_pass_fkey clears only gate_pass_id (custom SQL).
    unique('org_bot_keys_token_hash_key').on(table.tokenHash),
    unique('org_bot_keys_gate_pass_key').on(table.gatePassId),
    check('org_bot_keys_name_check', sql`((length(name) >= 1) AND (length(name) <= 100))`),
    check(
      'org_bot_keys_bot_user_id_len_check',
      sql`((bot_user_id IS NULL) OR ((length(bot_user_id) >= 1) AND (length(bot_user_id) <= 128)))`
    ),
    check('org_bot_keys_last_four_check', sql`(last_four ~ '^[A-Za-z0-9_-]{4}$'::text)`),
    check(
      'org_bot_keys_gate_pass_action_check',
      sql`(gate_pass_action = 'bot_key_create'::uts.gated_action)`
    ),
    check(
      'org_bot_keys_gate_pass_shape',
      sql`((gate_pass_id IS NOT NULL) OR (flagged_at IS NOT NULL) OR (revoked_at IS NOT NULL) OR (bot_user_id IS NOT NULL))`
    ),
    check(
      'org_bot_keys_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${daysIntervalBound(UTS_CREDENTIAL_MAX_LIFETIME_DAYS)})))`
    ),
    check(
      'org_bot_keys_status_shape',
      sql`(((kept_by IS NULL) = (kept_at IS NULL)) AND ((kept_at IS NULL) OR (flagged_at IS NOT NULL)) AND
CASE status
    WHEN 'active'::uts.bot_key_status THEN ((flagged_at IS NULL) AND (kept_at IS NULL) AND (revoked_at IS NULL))
    WHEN 'flagged'::uts.bot_key_status THEN ((flagged_at IS NOT NULL) AND (kept_at IS NULL) AND (revoked_at IS NULL))
    WHEN 'kept'::uts.bot_key_status THEN ((kept_at IS NOT NULL) AND (revoked_at IS NULL))
    ELSE (revoked_at IS NOT NULL)
END)`
    ),
  ]
);

export const ciTrustPolicies = uts.table(
  'ci_trust_policies',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    orgId: uuid('org_id'),
    gatePassId: uuid('gate_pass_id').notNull(),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .generatedAlwaysAs(sql`'ci_policy_create'::uts.gated_action`),
    repository: text().notNull(),
    repositoryId: bigintString('repository_id').notNull(),
    refPattern: text('ref_pattern'),
    environment: text(),
    audience: audience('audience').notNull(),
    scopes: scopeSet('scopes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    status: credentialStatus()
      .notNull()
      .default(sql`'active'::uts.credential_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('ci_trust_policies_account_idx').using('btree', table.accountId),
    index('ci_trust_policies_repository_idx')
      .using('btree', table.repositoryId)
      .where(sql`(status = 'active'::uts.credential_status)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'ci_trust_policies_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId, table.accountId, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'ci_trust_policies_gate_pass_fkey',
    }),
    unique('ci_trust_policies_gate_pass_key').on(table.gatePassId),
    check(
      'ci_trust_policies_repository_check',
      sql`(repository ~ '^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$'::text)`
    ),
    check('ci_trust_policies_repository_id_check', sql`(repository_id > 0)`),
    check(
      'ci_trust_policies_ref_pattern_check',
      sql`((length(ref_pattern) >= 1) AND (length(ref_pattern) <= 255))`
    ),
    check(
      'ci_trust_policies_environment_check',
      sql`((length(environment) >= 1) AND (length(environment) <= 255))`
    ),
    check(
      'ci_trust_policies_status_shape',
      sql`((status = 'revoked'::uts.credential_status) = (revoked_at IS NOT NULL))`
    ),
  ]
);

export const sandboxGrants = uts.table(
  'sandbox_grants',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    sandboxSessionId: text('sandbox_session_id').notNull(),
    allowedScopes: scopeSet('allowed_scopes').notNull(),
    orgId: uuid('org_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: sandboxGrantStatus()
      .notNull()
      .default(sql`'active'::uts.sandbox_grant_status`),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'string' }),
    authorizationId: text('authorization_id').notNull(),
    allocationId: text('allocation_id').notNull(),
  },
  table => [
    index('sandbox_grants_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'active'::uts.sandbox_grant_status)`),
    index('sandbox_grants_account_org_idx').using('btree', table.accountId, table.orgId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'sandbox_grants_account_id_fkey',
    }).onDelete('cascade'),
    unique('sandbox_grants_sandbox_session_id_key').on(table.sandboxSessionId),
    check(
      'sandbox_grants_sandbox_session_id_check',
      sql`((length(sandbox_session_id) >= 1) AND (length(sandbox_session_id) <= 256))`
    ),
    check('sandbox_grants_lifetime', sql`(expires_at > created_at)`),
    check(
      'sandbox_grants_status_shape',
      sql`((status = 'ended'::uts.sandbox_grant_status) = (ended_at IS NOT NULL))`
    ),
    check(
      'sandbox_grants_authorization_id_check',
      sql`((length(authorization_id) >= 1) AND (length(authorization_id) <= 256))`
    ),
    check(
      'sandbox_grants_allocation_id_check',
      sql`((length(allocation_id) >= 1) AND (length(allocation_id) <= 256))`
    ),
  ]
);

export const revocations = uts.table(
  'revocations',
  {
    id: bigintString('id').primaryKey().generatedAlwaysAsIdentity({ name: 'revocations_id_seq' }),
    kind: revocationKind().notNull(),
    subjectId: text('subject_id').notNull(),
    revokedBefore: timestamp('revoked_before', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    feedExpiresAt: timestamp('feed_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    feedSeq: bigint('feed_seq', { mode: 'number' }),
  },
  table => [
    index('revocations_feed_seq_idx').using('btree', table.feedSeq),
    index('revocations_feed_expires_idx').using('btree', table.feedExpiresAt),
    index('revocations_revoked_at_idx').using('btree', table.revokedAt),
    unique('revocations_kind_subject_key').on(table.kind, table.subjectId),
    check('revocations_not_in_future', sql`(revoked_at <= now())`),
    check(
      'revocations_subject_id_check',
      sql`((length(subject_id) >= 1) AND (length(subject_id) <= 255))`
    ),
    check(
      'revocations_kind_shape',
      sql`
CASE kind
    WHEN 'subject'::uts.revocation_kind THEN ((revoked_before IS NOT NULL) AND (revoked_before < feed_expires_at) AND (feed_expires_at >= (revoked_at + '00:10:00'::interval)))
    WHEN 'pat'::uts.revocation_kind THEN ((revoked_before IS NULL) AND (feed_expires_at = (revoked_at + '00:15:00'::interval)))
    ELSE ((revoked_before IS NULL) AND (feed_expires_at >= (revoked_at + '00:10:00'::interval)))
END`
    ),
  ]
);

/**
 * The transactional counter behind the revocation feed revision: the one row the stamp trigger
 * increments inside the revoking transaction, so `rev` commits or rolls back with its entry.
 */
export const backchannelLogoutOutbox = uts.table(
  'backchannel_logout_outbox',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    clientId: text('client_id').notNull(),
    subjectId: text('subject_id').notNull(),
    sid: uuid().notNull(),
    logoutUri: text('logout_uri').notNull(),
    status: text()
      .notNull()
      .default(sql`'pending'::text`),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'string' }),
    claimId: uuid('claim_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
  },
  table => [
    unique('backchannel_logout_outbox_client_sid_key').on(table.clientId, table.sid),
    index('backchannel_logout_outbox_due_idx')
      .using('btree', table.nextAttemptAt)
      .where(sql`(status = 'pending'::text)`),
    index('backchannel_logout_outbox_completed_idx')
      .using('btree', table.createdAt)
      .where(sql`(status = ANY (ARRAY['sent'::text, 'failed'::text]))`),
    index('backchannel_logout_outbox_pending_created_idx')
      .using('btree', table.createdAt)
      .where(sql`(status = 'pending'::text)`),
    check(
      'backchannel_logout_outbox_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text]))`
    ),
    check('backchannel_logout_outbox_attempts_check', sql`((attempts >= 0) AND (attempts <= 16))`),
    check(
      'backchannel_logout_outbox_client_id_check',
      sql`((length(client_id) >= 1) AND (length(client_id) <= 2048))`
    ),
    check(
      'backchannel_logout_outbox_subject_id_check',
      sql`((length(subject_id) >= 1) AND (length(subject_id) <= 255))`
    ),
    check(
      'backchannel_logout_outbox_logout_uri_check',
      sql`((length(logout_uri) >= 1) AND (length(logout_uri) <= 2048))`
    ),
    check(
      'backchannel_logout_outbox_last_error_check',
      sql`((last_error IS NULL) OR (length(last_error) <= 128))`
    ),
    check(
      'backchannel_logout_outbox_claim_shape',
      sql`((claimed_at IS NULL) = (claim_id IS NULL))`
    ),
    check(
      'backchannel_logout_outbox_status_shape',
      sql`(((status = 'pending'::text) AND (completed_at IS NULL)) OR ((status = ANY (ARRAY['sent'::text, 'failed'::text])) AND (completed_at IS NOT NULL) AND (claimed_at IS NULL) AND (claim_id IS NULL)))`
    ),
  ]
);

export const revocationFeedMeta = uts.table(
  'revocation_feed_meta',
  {
    id: smallint('id').primaryKey().notNull().default(1),
    rev: bigint('rev', { mode: 'number' }).notNull().default(0),
  },
  () => [check('revocation_feed_meta_singleton', sql`(id = 1)`)]
);

export const auditRelayWatermarks = uts.table(
  'audit_relay_watermarks',
  {
    shard: smallint().primaryKey().notNull(),
    lastTxid: xid8('last_txid')
      .notNull()
      .default(sql`'0'::xid8`),
    lastId: bigintString('last_id')
      .notNull()
      .default(sql`0`),
    lastSeq: bigintString('last_seq')
      .notNull()
      .default(sql`0`),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  () => [
    check('audit_relay_watermarks_shard_check', sql`((shard >= 0) AND (shard <= 7))`),
    check('audit_relay_watermarks_last_id_check', sql`(last_id >= 0)`),
    check('audit_relay_watermarks_last_seq_check', sql`(last_seq >= 0)`),
  ]
);

export const thirdPartyRotatedTokens = uts.table(
  'third_party_rotated_tokens',
  {
    tokenKey: uuid('token_key').primaryKey().notNull(),
    familyId: uuid('family_id').notNull(),
    familyExpiresAt: timestamp('family_expires_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
  },
  table => [index('third_party_rotated_tokens_expires_idx').using('btree', table.familyExpiresAt)]
);

export const thirdPartyRefreshTokens = uts.table(
  'third_party_refresh_tokens',
  {
    familyId: uuid('family_id').primaryKey().notNull(),
    tokenHash: sha256('token_hash').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    foreignKey({
      columns: [table.familyId],
      foreignColumns: [thirdPartyGrantFamilies.id],
      name: 'third_party_refresh_tokens_family_id_fkey',
    }).onDelete('cascade'),
    unique('third_party_refresh_tokens_token_hash_key').on(table.tokenHash),
    check(
      'third_party_refresh_tokens_lifetime',
      sql`((idle_expires_at > issued_at) AND (idle_expires_at <= (issued_at + ${THIRD_PARTY_REFRESH_IDLE_LIFETIME_BOUND})))`
    ),
  ]
);

export const authorizationCodes = uts.table(
  'authorization_codes',
  {
    codeHash: sha256('code_hash').primaryKey().notNull(),
    clientId: clientId('client_id').notNull(),
    clientKind: clientKind('client_kind').notNull(),
    accountId: accountId('account_id').notNull(),
    browserSessionId: uuid('browser_session_id'),
    redirectUri: text('redirect_uri').notNull(),
    resources: audience('resources')
      .array()
      .notNull()
      .default(sql`'{}'::uts.audience[]`),
    scopes: scopeSet('scopes').notNull(),
    orgId: uuid('org_id'),
    codeChallenge: pkceChallenge('code_challenge').notNull(),
    dpopJkt: sha256('dpop_jkt'),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }).notNull(),
    amr: authMethod('amr').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: codeStatus()
      .notNull()
      .default(sql`'issued'::uts.code_status`),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    consentId: uuid('consent_id'),
    grantId: uuid('grant_id'),
    selectedSsoConnection: text('selected_sso_connection'),
    selectedSsoOrganization: text('selected_sso_organization'),
    selectedSsoActivation: uuid('selected_sso_activation'),
    serviceAccountId: text('service_account_id'),
    nonce: text('nonce'),
    /** The RFC 9396 details of a third-party request (`UtsAuthorizationDetailsSchema`). */
    authorizationDetails: jsonb('authorization_details'),
    /** The approving browser session's `proven_auth_time`. */
    provenAuthTime: timestamp('proven_auth_time', { withTimezone: true, mode: 'string' }),
    /**
     * Whether this `kilo-mobile` code was approved after a Turnstile check on the interactive
     * browser confirmation page, permitting a proofless exchange at `/token`. Immutable after
     * issuance (never granted UPDATE to `uts_app`).
     */
    mobileBrowserVerified: boolean('mobile_browser_verified').notNull().default(false),
  },
  table => [
    check(
      'authorization_codes_authorization_details_check',
      sql`((authorization_details IS NULL) OR ((jsonb_typeof(authorization_details) = 'array'::text) AND (octet_length((authorization_details)::text) <= 4096)))`
    ),
    check(
      'authorization_codes_service_account_id_check',
      sql`((service_account_id IS NULL) OR ((length(service_account_id) >= 1) AND (length(service_account_id) <= 128) AND (service_account_id ~~ 'bot-sa-%'::text)))`
    ),
    check(
      'authorization_codes_nonce_check',
      sql`((nonce IS NULL) OR ((length(nonce) >= 1) AND (length(nonce) <= 512) AND (nonce !~ '[[:cntrl:]]'::text)))`
    ),
    index('authorization_codes_browser_session_idx')
      .using('btree', table.browserSessionId)
      .where(sql`(browser_session_id IS NOT NULL)`),
    index('authorization_codes_consent_idx')
      .using('btree', table.consentId)
      .where(sql`(consent_id IS NOT NULL)`),
    index('authorization_codes_expires_idx').using('btree', table.expiresAt),
    index('authorization_codes_account_expires_idx').using(
      'btree',
      table.accountId,
      table.expiresAt
    ),
    index('authorization_codes_issued_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'issued'::uts.code_status)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'authorization_codes_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'authorization_codes_browser_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.consentId],
      foreignColumns: [thirdPartyConsents.id],
      name: 'authorization_codes_consent_id_fkey',
    }).onDelete('cascade'),
    check(
      'authorization_codes_redirect_uri_check',
      sql`((length(redirect_uri) >= 1) AND (length(redirect_uri) <= 2048))`
    ),
    check(
      'authorization_codes_resources_check',
      sql`((cardinality(resources) <= 8) AND (array_position(resources, (NULL::text)::uts.audience) IS NULL))`
    ),
    check(
      'authorization_codes_amr_check',
      sql`(((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))`
    ),
    check(
      'authorization_codes_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_NATIVE_CODE_LIFETIME_SECONDS)})))`
    ),
    check(
      'authorization_codes_status_shape',
      sql`((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL))`
    ),
    check(
      'authorization_codes_consent_shape',
      sql`((client_kind = 'third_party'::uts.client_kind) = (consent_id IS NOT NULL))`
    ),
    check(
      'authorization_codes_grant_shape',
      sql`((status = 'consumed'::uts.code_status) = (grant_id IS NOT NULL))`
    ),
    check(
      'authorization_codes_dpop_shape',
      sql`
CASE
    WHEN (client_kind = 'third_party'::uts.client_kind) THEN true
    WHEN ((client_id)::text = 'kilo-web'::text) THEN ((dpop_jkt IS NULL) AND (browser_session_id IS NOT NULL))
    ELSE (dpop_jkt IS NOT NULL)
END`
    ),
    check(
      'authorization_codes_selected_sso_shape',
      sql`(num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = ANY (ARRAY[0, 3]))`
    ),
    check(
      'authorization_codes_mobile_browser_verified_shape',
      sql`((NOT mobile_browser_verified) OR (((client_id)::text = 'kilo-mobile'::text) AND (client_kind = 'first_party'::uts.client_kind) AND (browser_session_id IS NOT NULL)))`
    ),
  ]
);

export const webauthnChallenges = uts.table(
  'webauthn_challenges',
  {
    challengeHash: sha256('challenge_hash').primaryKey().notNull(),
    ceremony: webauthnCeremony().notNull(),
    rpId: text('rp_id').notNull(),
    accountId: accountId('account_id'),
    browserSessionId: uuid('browser_session_id'),
    userHandle: bytea('user_handle'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: codeStatus()
      .notNull()
      .default(sql`'issued'::uts.code_status`),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('webauthn_challenges_expires_idx').using('btree', table.expiresAt),
    index('webauthn_challenges_session_idx')
      .using('btree', table.browserSessionId)
      .where(sql`(browser_session_id IS NOT NULL)`),
    index('webauthn_challenges_account_idx')
      .using('btree', table.accountId)
      .where(sql`(account_id IS NOT NULL)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'webauthn_challenges_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'webauthn_challenges_browser_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'webauthn_challenges_rp_id_check',
      sql`((length(rp_id) >= 1) AND (length(rp_id) <= 253))`
    ),
    check(
      'webauthn_challenges_user_handle_check',
      sql`((octet_length(user_handle) >= 16) AND (octet_length(user_handle) <= 64))`
    ),
    check(
      'webauthn_challenges_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS)})))`
    ),
    check(
      'webauthn_challenges_ceremony_shape',
      sql`
CASE ceremony
    WHEN 'sign_in'::uts.webauthn_ceremony THEN ((account_id IS NULL) AND (browser_session_id IS NULL) AND (user_handle IS NULL))
    WHEN 'registration'::uts.webauthn_ceremony THEN ((account_id IS NOT NULL) AND (browser_session_id IS NOT NULL) AND (user_handle IS NOT NULL))
    ELSE ((account_id IS NOT NULL) AND (browser_session_id IS NOT NULL) AND (user_handle IS NULL))
END`
    ),
    check(
      'webauthn_challenges_status_shape',
      sql`((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL))`
    ),
  ]
);

export const accountUserCodeFailures = uts.table(
  'account_user_code_failures',
  {
    accountId: accountId('account_id').primaryKey().notNull(),
    failures: smallint().notNull(),
    windowStartedAt: timestamp('window_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
  },
  table => [
    index('account_user_code_failures_window_idx').using('btree', table.windowStartedAt),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'account_user_code_failures_account_id_fkey',
    }).onDelete('cascade'),
    check(
      'account_user_code_failures_failures_check',
      sql`((failures >= 1) AND (failures <= ${sql.raw(String(ACCOUNT_USER_CODE_MAX_FAILURES))}))`
    ),
  ]
);

export const networkUserCodeFailures = uts.table(
  'network_user_code_failures',
  {
    clientNetwork: inet('client_network').primaryKey().notNull(),
    failures: smallint().notNull(),
    windowStartedAt: timestamp('window_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
  },
  table => [
    index('network_user_code_failures_window_idx').using('btree', table.windowStartedAt),
    check(
      'network_user_code_failures_client_network_check',
      sql`(client_network = (network(client_network))::inet)`
    ),
    check(
      'network_user_code_failures_failures_check',
      sql`((failures >= 1) AND (failures <= ${sql.raw(String(NETWORK_USER_CODE_MAX_FAILURES))}))`
    ),
  ]
);

export const deviceCodes = uts.table(
  'device_codes',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    deviceCodeHash: sha256('device_code_hash').notNull(),
    userCodeHash: sha256('user_code_hash').notNull(),
    clientId: clientId('client_id').notNull(),
    scopes: scopeSet('scopes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    pollIntervalSeconds: smallint('poll_interval_seconds')
      .notNull()
      .default(sql`5`),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true, mode: 'string' }),
    userAgent: text('user_agent'),
    clientIp: inet('client_ip'),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    status: deviceCodeStatus()
      .notNull()
      .default(sql`'pending'::uts.device_code_status`),
    accountId: accountId('account_id'),
    gatePassId: uuid('gate_pass_id'),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .generatedAlwaysAs(sql`'device_approve'::uts.gated_action`),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'string' }),
    deniedAt: timestamp('denied_at', { withTimezone: true, mode: 'string' }),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }),
    amr: authMethod('amr').array(),
    grantId: uuid('grant_id'),
    dpopJkt: sha256('dpop_jkt'),
    anonymousWriter: inet('anonymous_writer').generatedAlwaysAs(
      sql`uts.anonymous_writer(client_ip)`
    ),
    approvalSource: text('approval_source').$type<'typed' | 'link'>(),
    orgId: uuid('org_id'),
    selectedSsoConnection: text('selected_sso_connection'),
    selectedSsoOrganization: text('selected_sso_organization'),
    selectedSsoActivation: uuid('selected_sso_activation'),
    resources: text().array(),
    authorizationDetails: jsonb('authorization_details'),
    /** When the user last proved who they are before approving, a passkey step-up included. */
    provenAuthTime: timestamp('proven_auth_time', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('device_codes_approved_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'approved'::uts.device_code_status)`),
    index('device_codes_account_approved_idx')
      .using('btree', table.accountId, table.approvedAt.desc().nullsFirst())
      .where(sql`(approved_at IS NOT NULL)`),
    index('device_codes_expires_idx').using('btree', table.expiresAt),
    index('device_codes_pending_writer_idx')
      .using('btree', table.anonymousWriter)
      .where(sql`(status = 'pending'::uts.device_code_status)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'device_codes_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId, table.accountId, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'device_codes_gate_pass_fkey',
    }),
    unique('device_codes_device_code_hash_key').on(table.deviceCodeHash),
    unique('device_codes_user_code_hash_key').on(table.userCodeHash),
    unique('device_codes_gate_pass_key').on(table.gatePassId),
    check(
      'device_codes_poll_interval_seconds_check',
      sql`((poll_interval_seconds >= 1) AND (poll_interval_seconds <= 60))`
    ),
    check('device_codes_user_agent_check', sql`(length(user_agent) <= 512)`),
    check('device_codes_asn_check', sql`(asn > 0)`),
    check('device_codes_city_check', sql`(length(city) <= 128)`),
    check(
      'device_codes_selected_sso_shape',
      sql`(((num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 3) OR (((client_id)::text !~~ 'https://%'::text) AND (status = ANY (ARRAY['approved'::uts.device_code_status, 'consumed'::uts.device_code_status])) AND (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 0))) AND (((client_id)::text !~~ 'https://%'::text) OR (org_id IS NULL)))`
    ),
    check(
      'device_codes_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_DEVICE_CODE_LIFETIME_SECONDS)})))`
    ),
    check(
      'device_codes_resources_valid',
      sql`((resources IS NULL) OR uts.is_resource_set(resources))`
    ),
    check(
      'device_codes_authorization_details_check',
      sql`((authorization_details IS NULL) OR ((jsonb_typeof(authorization_details) = 'array'::text) AND (octet_length((authorization_details)::text) <= 4096)))`
    ),
    check(
      'device_codes_status_shape',
      sql`
CASE status
    WHEN 'pending'::uts.device_code_status THEN ((account_id IS NULL) AND (gate_pass_id IS NULL) AND (approved_at IS NULL) AND (denied_at IS NULL) AND (consumed_at IS NULL))
    WHEN 'approved'::uts.device_code_status THEN ((account_id IS NOT NULL) AND (gate_pass_id IS NOT NULL) AND (approved_at IS NOT NULL) AND (denied_at IS NULL) AND (consumed_at IS NULL))
    WHEN 'denied'::uts.device_code_status THEN ((account_id IS NOT NULL) AND (gate_pass_id IS NULL) AND (approved_at IS NULL) AND (denied_at IS NOT NULL) AND (consumed_at IS NULL))
    ELSE ((account_id IS NOT NULL) AND (gate_pass_id IS NOT NULL) AND (approved_at IS NOT NULL) AND (denied_at IS NULL) AND (consumed_at IS NOT NULL))
END`
    ),
    check(
      'device_codes_amr_check',
      sql`(((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))`
    ),
    check(
      'device_codes_approval_shape',
      sql`((status = ANY (ARRAY['approved'::uts.device_code_status, 'consumed'::uts.device_code_status])) = ((auth_time IS NOT NULL) AND (amr IS NOT NULL)))`
    ),
    check(
      'device_codes_grant_shape',
      sql`(((status = 'consumed'::uts.device_code_status) = (grant_id IS NOT NULL)) AND ((dpop_jkt IS NOT NULL) = ((grant_id IS NOT NULL) AND ((client_id)::text !~~ 'https://%'::text))))`
    ),
  ]
);

export const passkeyCredentials = uts.table(
  'passkey_credentials',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    credentialId: bytea('credential_id').notNull(),
    publicKey: bytea('public_key').notNull(),
    signCount: bigintString('sign_count')
      .notNull()
      .default(sql`0`),
    aaguid: uuid(),
    transports: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    backupEligible: boolean('backup_eligible').notNull(),
    backedUp: boolean('backed_up').notNull(),
    rpId: text('rp_id').notNull(),
    name: text().notNull(),
    addedAt: timestamp('added_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    userHandle: bytea('user_handle').notNull(),
    gatePassId: uuid('gate_pass_id'),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .generatedAlwaysAs(sql`'passkey_add'::uts.gated_action`),
    deniedAuditedAt: timestamp('denied_audited_at', { withTimezone: true, mode: 'string' }),
    importedAt: timestamp('imported_at', { withTimezone: true, mode: 'string' }),
    lastChallengeHash: sha256('last_challenge_hash'),
    registrationChallengeHash: sha256('registration_challenge_hash'),
  },
  table => [
    index('passkey_credentials_account_idx').using('btree', table.accountId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'passkey_credentials_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId, table.accountId, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'passkey_credentials_gate_pass_fkey',
    }),
    unique('passkey_credentials_credential_id_key').on(table.credentialId),
    unique('passkey_credentials_gate_pass_key').on(table.gatePassId),
    unique('passkey_credentials_registration_challenge_key').on(table.registrationChallengeHash),
    check(
      'passkey_credentials_credential_id_check',
      sql`((octet_length(credential_id) >= 16) AND (octet_length(credential_id) <= 1023))`
    ),
    check(
      'passkey_credentials_public_key_check',
      sql`((octet_length(public_key) >= 1) AND (octet_length(public_key) <= 2048))`
    ),
    check('passkey_credentials_sign_count_check', sql`(sign_count >= 0)`),
    check(
      'passkey_credentials_rp_id_check',
      sql`((length(rp_id) >= 1) AND (length(rp_id) <= 253))`
    ),
    check('passkey_credentials_name_check', sql`((length(name) >= 1) AND (length(name) <= 100))`),
    check('passkey_credentials_backup_shape', sql`(backup_eligible OR (NOT backed_up))`),
    check(
      'passkey_credentials_user_handle_check',
      sql`((octet_length(user_handle) >= 16) AND (octet_length(user_handle) <= 64))`
    ),
    check('passkey_credentials_origin', sql`((gate_pass_id IS NULL) = (imported_at IS NOT NULL))`),
  ]
);

export const tickets = uts.table(
  'tickets',
  {
    ticketHash: sha256('ticket_hash').primaryKey().notNull(),
    purpose: ticketPurpose().notNull(),
    audience: audience('audience').notNull(),
    accountId: accountId('account_id').notNull(),
    resource: text(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: codeStatus()
      .notNull()
      .default(sql`'issued'::uts.code_status`),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    grantId: uuid('grant_id'),
    clientId: clientId('client_id').notNull(),
    orgId: uuid('org_id'),
    deniedAuditedAt: timestamp('denied_audited_at', { withTimezone: true, mode: 'string' }),
    webSessionId: uuid('web_session_id'),
  },
  table => [
    index('tickets_expires_idx').using('btree', table.expiresAt),
    index('tickets_account_idx').using('btree', table.accountId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'tickets_account_id_fkey',
    }).onDelete('cascade'),
    check('tickets_resource_check', sql`((length(resource) >= 1) AND (length(resource) <= 256))`),
    check(
      'tickets_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_TICKET_LIFETIME_SECONDS)})))`
    ),
    check(
      'tickets_status_shape',
      sql`((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL))`
    ),
    check('tickets_source_shape', sql`(num_nonnulls(grant_id, web_session_id) = 1)`),
  ]
);

export const signInFlows = uts.table(
  'sign_in_flows',
  {
    stateHash: sha256('state_hash').primaryKey().notNull(),
    provider: signInProvider().notNull(),
    binderHash: sha256('binder_hash').notNull(),
    intent: signInIntent().notNull(),
    linkSessionId: uuid('link_session_id'),
    gatePassId: uuid('gate_pass_id'),
    returnTo: text('return_to').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    status: codeStatus()
      .notNull()
      .default(sql`'issued'::uts.code_status`),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    selectedSsoActivation: uuid('selected_sso_activation'),
    methodProofHash: sha256('method_proof_hash'),
    workosConnectionId: text('workos_connection_id'),
    workosOrganizationId: text('workos_organization_id'),
    appOrganizationId: uuid('app_organization_id'),
    exchangeAttempts: smallint('exchange_attempts')
      .notNull()
      .default(sql`0`),
  },
  table => [
    index('sign_in_flows_expires_idx').using('btree', table.expiresAt),
    index('sign_in_flows_gate_pass_idx')
      .using('btree', table.gatePassId)
      .where(sql`(gate_pass_id IS NOT NULL)`),
    index('sign_in_flows_link_session_idx')
      .using('btree', table.linkSessionId)
      .where(sql`(link_session_id IS NOT NULL)`),
    index('sign_in_flows_workos_connection_consumed_idx')
      .using('btree', table.workosConnectionId, table.consumedAt)
      .where(
        sql`((provider = 'workos'::uts.sign_in_provider) AND (intent = 'sign_in'::uts.sign_in_intent) AND (status = 'consumed'::uts.code_status))`
      ),
    foreignKey({
      columns: [table.linkSessionId],
      foreignColumns: [browserSessions.id],
      name: 'sign_in_flows_link_session_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.gatePassId],
      foreignColumns: [gatePasses.id],
      name: 'sign_in_flows_gate_pass_id_fkey',
    }).onDelete('cascade'),
    check(
      'sign_in_flows_provider_check',
      sql`((provider <> 'email'::uts.sign_in_provider) OR (intent = 'sign_in'::uts.sign_in_intent))`
    ),
    check(
      'sign_in_flows_return_to_check',
      sql`((length(return_to) <= ${sql.raw(String(SIGN_IN_RETURN_PATH_MAX_LENGTH))}) AND (return_to ~ '^/([^/\\\\]|$)'::text))`
    ),
    check(
      'sign_in_flows_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS)})))`
    ),
    check(
      'sign_in_flows_intent_shape',
      sql`(((intent = 'link'::uts.sign_in_intent) = (link_session_id IS NOT NULL)) AND ((link_session_id IS NULL) = (gate_pass_id IS NULL)))`
    ),
    check(
      'sign_in_flows_sso_shape',
      sql`((provider = 'workos'::uts.sign_in_provider) = (workos_connection_id IS NOT NULL))`
    ),
    check(
      'sign_in_flows_workos_shape',
      sql`((workos_organization_id IS NULL) OR (workos_connection_id IS NOT NULL))`
    ),
    check(
      'sign_in_flows_status_shape',
      sql`((status = 'consumed'::uts.code_status) = (consumed_at IS NOT NULL))`
    ),
  ]
);

export const signInSignupJa4 = uts.table(
  'sign_in_signup_ja4',
  {
    txHash: sha256('tx_hash').primaryKey().notNull(),
    ja4: text().notNull(),
    binderHash: sha256('binder_hash'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    boundAt: timestamp('bound_at', { withTimezone: true, mode: 'string' }),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('sign_in_signup_ja4_expires_idx').using('btree', table.expiresAt),
    check('sign_in_signup_ja4_digest', sql`(ja4 ~ '^[a-z0-9_]{1,128}$'::text)`),
    check(
      'sign_in_signup_ja4_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_SIGNUP_JA4_LIFETIME_SECONDS)})))`
    ),
    check('sign_in_signup_ja4_bind_shape', sql`((binder_hash IS NULL) = (bound_at IS NULL))`),
  ]
);

export const signInPendingSignups = uts.table(
  'sign_in_pending_signups',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    /** The one Web user id the create makes from this row; reused on every retry. */
    admissionId: uuid('admission_id').notNull(),
    provider: signInProvider().notNull(),
    /** The provider subject, or the mail address an email code or link proved. */
    subject: text().notNull(),
    email: email('email').notNull(),
    emailProven: boolean('email_proven').notNull(),
    method: authMethod().notNull(),
    /** Whether the start that proved the identity already passed Turnstile. */
    turnstilePassed: boolean('turnstile_passed').notNull(),
    clientId: text('client_id'),
    hostedDomain: text('hosted_domain'),
    name: text('name'),
    imageUrl: text('image_url'),
    returnTo: text('return_to').notNull(),
    cookieHash: sha256('cookie_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    vercelJa4: text('vercel_ja4'),
    providerIssuer: text('provider_issuer'),
    providerSid: text('provider_sid'),
    /** When the provider proved the user, or null when it could have answered silently. */
    provenAuthTime: timestamp('proven_auth_time', { withTimezone: true, mode: 'string' }),
  },
  table => [
    unique('sign_in_pending_signups_admission_key').on(table.admissionId),
    unique('sign_in_pending_signups_cookie_key').on(table.cookieHash),
    index('sign_in_pending_signups_expires_idx').using('btree', table.expiresAt),
    check(
      'sign_in_pending_signups_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${clockIntervalBound(UTS_PENDING_SIGNUP_LIFETIME_SECONDS)})))`
    ),
    check(
      'sign_in_pending_signups_return_to_check',
      sql`((length(return_to) <= ${sql.raw(String(SIGN_IN_RETURN_PATH_MAX_LENGTH))}) AND (return_to ~ '^/([^/\\\\]|$)'::text) AND (return_to !~ '[[:cntrl:]]'::text))`
    ),
    check(
      'sign_in_pending_signups_subject_check',
      sql`((length(subject) >= 1) AND (length(subject) <= 320))`
    ),
    check(
      'sign_in_pending_signups_method_check',
      sql`(method = ANY (ARRAY['oauth'::uts.auth_method, 'email_code'::uts.auth_method, 'email_link'::uts.auth_method]))`
    ),
    check(
      'sign_in_pending_signups_profile_check',
      sql`(((name IS NULL) OR (length(name) <= 256)) AND ((image_url IS NULL) OR (length(image_url) <= 2048)) AND ((hosted_domain IS NULL) OR (length(hosted_domain) <= 253)) AND ((client_id IS NULL) OR (length(client_id) <= 512)))`
    ),
    check(
      'sign_in_pending_signups_consumed_shape',
      sql`((consumed_at IS NULL) OR (consumed_at >= created_at))`
    ),
    check(
      'sign_in_pending_signups_vercel_ja4',
      sql`((vercel_ja4 IS NULL) OR (vercel_ja4 ~ '^[a-z0-9_]{1,128}$'::text))`
    ),
    check(
      'sign_in_pending_signups_provider_sid_shape',
      sql`((num_nonnulls(provider_issuer, provider_sid) = ANY (ARRAY[0, 2])) AND ((provider_issuer IS NULL) OR ((length(provider_issuer) >= 1) AND (length(provider_issuer) <= 2048))) AND ((provider_sid IS NULL) OR ((length(provider_sid) >= 1) AND (length(provider_sid) <= 512))))`
    ),
  ]
);

/** The canonical browser-session retention clock shared by the cleanup index and maintenance query. */
export const BROWSER_SESSION_RETENTION_CLOCK = sql`GREATEST(LEAST(idle_expires_at, expires_at, COALESCE(revoked_at, 'infinity'::timestamp with time zone)), COALESCE(cleanup_kept_at, '-infinity'::timestamp with time zone))`;

export const browserSessions = uts.table(
  'browser_sessions',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    tokenHash: sha256('token_hash'),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }).notNull(),
    amr: authMethod('amr').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    userAgent: text('user_agent'),
    clientIp: inet('client_ip'),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    status: sessionStatus()
      .notNull()
      .default(sql`'active'::uts.session_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: revokeReason('revoke_reason'),
    deniedAuditedAt: timestamp('denied_audited_at', { withTimezone: true, mode: 'string' }),
    cleanupKeptAt: timestamp('cleanup_kept_at', { withTimezone: true, mode: 'string' }),
    deviceKeyHash: sha256('device_key_hash'),
    handleHash: sha256('handle_hash'),
    handleIssuedAt: timestamp('handle_issued_at', { withTimezone: true, mode: 'string' }),
    handleAuthTime: timestamp('handle_auth_time', { withTimezone: true, mode: 'string' }),
    handleAmr: authMethod('handle_amr').array(),
    ssoConnectionId: text('sso_connection_id'),
    ssoOrganizationId: text('sso_organization_id'),
    selectedSsoActivation: uuid('selected_sso_activation'),
    /** The step-up purpose the handle's ceremony proved; no authority on its own. */
    handleStepUpPurpose: text('handle_step_up_purpose'),
    /** Upstream OIDC session binding from the verified sign-in ID token (Back-Channel Logout). */
    providerIssuer: text('provider_issuer'),
    providerClientId: text('provider_client_id'),
    providerSid: text('provider_sid'),
    /**
     * When the user proved who they are for this session; null for a provider sign-in that could
     * have been silent. `auth_time` is only when the session was created.
     */
    provenAuthTime: timestamp('proven_auth_time', { withTimezone: true, mode: 'string' }),
    /** The session that took over this one's OIDC families (src/bff/session-end.ts). */
    replacedBySessionId: uuid('replaced_by_session_id'),
  },
  table => [
    index('browser_sessions_account_idx')
      .using('btree', table.accountId)
      .where(sql`(status = 'active'::uts.session_status)`),
    index('browser_sessions_account_revoked_idx')
      .using('btree', table.accountId, table.revokedAt)
      .where(sql`(status = 'revoked'::uts.session_status)`),
    index('browser_sessions_provider_sid_idx')
      .using('btree', table.providerIssuer, table.providerClientId, table.providerSid)
      .where(sql`((status = 'active'::uts.session_status) AND (provider_sid IS NOT NULL))`),
    index('browser_sessions_cleanup_idx').using('btree', BROWSER_SESSION_RETENTION_CLOCK),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'browser_sessions_account_id_fkey',
    }).onDelete('cascade'),
    unique('browser_sessions_token_hash_key').on(table.tokenHash),
    unique('browser_sessions_handle_hash_key').on(table.handleHash),
    check('browser_sessions_user_agent_check', sql`(length(user_agent) <= 512)`),
    check(
      'browser_sessions_amr_check',
      sql`(((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))`
    ),
    check('browser_sessions_asn_check', sql`(asn > 0)`),
    check('browser_sessions_city_check', sql`(length(city) <= 128)`),
    check(
      'browser_sessions_lifetime',
      sql`((expires_at > created_at) AND (expires_at <= (created_at + ${daysIntervalBound(UTS_BROWSER_SESSION_ABSOLUTE_SECONDS / 86_400)})) AND (idle_expires_at <= expires_at) AND (idle_expires_at <= (last_seen_at + ${daysIntervalBound(UTS_BROWSER_SESSION_IDLE_SECONDS / 86_400)})))`
    ),
    check(
      'browser_sessions_status_shape',
      sql`(((status = 'active'::uts.session_status) AND (revoked_at IS NULL) AND (revoke_reason IS NULL)) OR ((status = 'revoked'::uts.session_status) AND (revoked_at IS NOT NULL) AND (revoke_reason IS NOT NULL)))`
    ),
    check(
      'browser_sessions_handle_amr_check',
      sql`(((cardinality(handle_amr) >= 1) AND (cardinality(handle_amr) <= 8)) AND (array_position(handle_amr, NULL::uts.auth_method) IS NULL))`
    ),
    check(
      'browser_sessions_sso_connection_id_check',
      sql`((length(sso_connection_id) >= 1) AND (length(sso_connection_id) <= 255))`
    ),
    check(
      'browser_sessions_sso_organization_id_check',
      sql`((length(sso_organization_id) >= 1) AND (length(sso_organization_id) <= 255))`
    ),
    check(
      'browser_sessions_handle_shape',
      sql`(num_nulls(handle_hash, handle_issued_at, handle_auth_time, handle_amr) = ANY (ARRAY[0, 4]))`
    ),
    check('browser_sessions_holder', sql`((token_hash IS NOT NULL) OR (handle_hash IS NOT NULL))`),
    check(
      'browser_sessions_sso_shape',
      sql`(((sso_connection_id IS NULL) OR ('sso'::uts.auth_method = ANY (amr))) AND ((sso_organization_id IS NULL) OR (sso_connection_id IS NOT NULL)))`
    ),
    check(
      'browser_sessions_provider_sid_shape',
      sql`((num_nonnulls(provider_issuer, provider_client_id, provider_sid) = ANY (ARRAY[0, 3])) AND ((provider_issuer IS NULL) OR ((length(provider_issuer) >= 1) AND (length(provider_issuer) <= 2048))) AND ((provider_client_id IS NULL) OR ((length(provider_client_id) >= 1) AND (length(provider_client_id) <= 512))) AND ((provider_sid IS NULL) OR ((length(provider_sid) >= 1) AND (length(provider_sid) <= 512))))`
    ),
  ]
);

export const notices = uts.table(
  'notices',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    kind: noticeKind().notNull(),
    details: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    auditEventId: uuid('audit_event_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    delivery: noticeDelivery()
      .notNull()
      .default(sql`'pending'::uts.notice_delivery`),
    deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'string' }),
    failedAt: timestamp('failed_at', { withTimezone: true, mode: 'string' }),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'string' }),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    rounds: smallint()
      .notNull()
      .default(sql`0`),
    claimId: uuid('claim_id'),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'string' }),
    recipientEmail: email('recipient_email'),
    oldEmail: email('old_email'),
  },
  table => [
    index('notices_account_idx').using('btree', table.accountId, table.createdAt),
    index('notices_due_idx')
      .using('btree', table.nextAttemptAt)
      .where(sql`(delivery = 'pending'::uts.notice_delivery)`),
    index('notices_pending_created_idx')
      .using('btree', table.createdAt, table.nextAttemptAt)
      .where(sql`(delivery = 'pending'::uts.notice_delivery)`),
    index('notices_finished_idx')
      .using('btree', table.createdAt)
      .where(
        sql`(delivery = ANY (ARRAY['delivered'::uts.notice_delivery, 'failed'::uts.notice_delivery]))`
      ),
    index('notices_sending_idx')
      .using('btree', table.claimedAt)
      .where(sql`(delivery = 'sending'::uts.notice_delivery)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'notices_account_id_fkey',
    }).onDelete('cascade'),
    check(
      'notices_details_check',
      sql`((jsonb_typeof(details) = 'object'::text) AND (octet_length((details)::text) <= 2048))`
    ),
    check(
      'notices_rounds_check',
      sql`((rounds >= 0) AND (rounds <= ${sql.raw(String(UTS_NOTICE_DELIVERY_MAX_ROUNDS))}))`
    ),
    check(
      'notices_old_email_kind',
      sql`((old_email IS NULL) OR (kind = 'primary_email_changed'::uts.notice_kind))`
    ),
    check(
      'notices_delivery_shape',
      sql`
CASE delivery
    WHEN 'pending'::uts.notice_delivery THEN ((claim_id IS NULL) AND (claimed_at IS NULL) AND (delivered_at IS NULL) AND (failed_at IS NULL) AND (rounds < ${sql.raw(String(UTS_NOTICE_DELIVERY_MAX_ROUNDS))}) AND (recipient_email IS NOT NULL))
    WHEN 'sending'::uts.notice_delivery THEN ((claim_id IS NOT NULL) AND (claimed_at IS NOT NULL) AND (delivered_at IS NULL) AND (failed_at IS NULL) AND (rounds >= 1) AND (recipient_email IS NOT NULL))
    WHEN 'delivered'::uts.notice_delivery THEN ((claim_id IS NULL) AND (claimed_at IS NULL) AND (delivered_at IS NOT NULL) AND (failed_at IS NULL) AND (recipient_email IS NULL) AND (old_email IS NULL))
    ELSE ((claim_id IS NULL) AND (claimed_at IS NULL) AND (delivered_at IS NULL) AND (failed_at IS NOT NULL) AND (recipient_email IS NULL) AND (old_email IS NULL))
END`
    ),
  ]
);

export const signIns = uts.table(
  'sign_ins',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    sessionKind: signInSessionKind('session_kind').notNull(),
    browserSessionId: uuid('browser_session_id'),
    deviceSessionId: uuid('device_session_id'),
    signedInAt: timestamp('signed_in_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    amr: authMethod('amr').array().notNull(),
    deviceLabel: text('device_label'),
    platform: text(),
    clientIp: inet('client_ip'),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    newDevice: boolean('new_device').notNull(),
    newNetwork: boolean('new_network').notNull(),
    noticeId: uuid('notice_id'),
  },
  table => [
    index('sign_ins_account_idx').using('btree', table.accountId, table.signedInAt),
    index('sign_ins_browser_session_idx')
      .using('btree', table.browserSessionId)
      .where(sql`(browser_session_id IS NOT NULL)`),
    index('sign_ins_device_session_idx')
      .using('btree', table.deviceSessionId)
      .where(sql`(device_session_id IS NOT NULL)`),
    index('sign_ins_notice_idx')
      .using('btree', table.noticeId)
      .where(sql`(notice_id IS NOT NULL)`),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'sign_ins_browser_session_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessions.id],
      name: 'sign_ins_device_session_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.noticeId],
      foreignColumns: [notices.id],
      name: 'sign_ins_notice_id_fkey',
    }).onDelete('set null'),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'sign_ins_account_id_fkey',
    }).onDelete('cascade'),
    check(
      'sign_ins_amr_check',
      sql`(((cardinality(amr) >= 1) AND (cardinality(amr) <= 8)) AND (array_position(amr, NULL::uts.auth_method) IS NULL))`
    ),
    check(
      'sign_ins_device_label_check',
      sql`((length(device_label) >= 1) AND (length(device_label) <= 128))`
    ),
    check('sign_ins_platform_check', sql`((length(platform) >= 1) AND (length(platform) <= 64))`),
    check('sign_ins_asn_check', sql`(asn > 0)`),
    check('sign_ins_city_check', sql`(length(city) <= 128)`),
    check(
      'sign_ins_session_shape',
      sql`
CASE session_kind
    WHEN 'browser'::uts.sign_in_session_kind THEN (device_session_id IS NULL)
    ELSE (browser_session_id IS NULL)
END`
    ),
    check('sign_ins_notice_shape', sql`((notice_id IS NULL) OR (new_device AND new_network))`),
  ]
);

export const subjectTombstones = uts.table(
  'subject_tombstones',
  {
    id: bigintString('id')
      .primaryKey()
      .generatedAlwaysAsIdentity({ name: 'subject_tombstones_id_seq' }),
    subject: text().notNull(),
    operation: subjectOperation().notNull(),
    reason: text(),
    sourceVersion: bigintString('source_version').notNull(),
    operationId: uuid('operation_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  table => [
    uniqueIndex('subject_tombstones_deleted_key')
      .using('btree', table.subject)
      .where(sql`(reason = 'account_deleted'::text)`),
    index('subject_tombstones_subject_idx').using('btree', table.subject),
    unique('subject_tombstones_operation_key').on(table.operationId),
    check(
      'subject_tombstones_subject_check',
      sql`((length(subject) >= 1) AND (length(subject) <= 255))`
    ),
    check('subject_tombstones_reason_check', sql`(reason ~ '^[a-z_]{1,64}$'::text)`),
    check(
      'subject_tombstones_source_version_check',
      sql`((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))`
    ),
  ]
);

export const appAttestKeys = uts.table(
  'app_attest_keys',
  {
    keyId: sha256('key_id').primaryKey().notNull(),
    publicKey: bytea('public_key').notNull(),
    signCount: bigintString('sign_count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    lastCodeHash: sha256('last_code_hash'),
  },
  table => [
    index('app_attest_keys_last_used_idx').using('btree', table.lastUsedAt),
    check(
      'app_attest_keys_public_key_check',
      sql`((octet_length(public_key) = 65) AND (get_byte(public_key, 0) = 4))`
    ),
    check(
      'app_attest_keys_sign_count_check',
      sql`((sign_count >= 0) AND (sign_count <= '4294967295'::bigint))`
    ),
    check('app_attest_keys_key_id_of_point', sql`((key_id)::bytea = sha256(public_key))`),
  ]
);

export const subjectOperations = uts.table(
  'subject_operations',
  {
    operationId: uuid('operation_id').primaryKey().notNull(),
    operation: subjectOperation().notNull(),
    target: text().notNull(),
    sourceVersion: bigintString('source_version').notNull(),
    feedEntries: jsonb('feed_entries')
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    credentialTargetRef: sha256('credential_target_ref'),
    credentialRecoveryRequired: boolean('credential_recovery_required')
      .notNull()
      .default(sql`false`),
    requestDigest: bytea('request_digest'),
  },
  table => [
    index('subject_operations_target_source_version_idx').using(
      'btree',
      table.target,
      table.sourceVersion
    ),
    index('subject_operations_expires_idx').using('btree', table.expiresAt),
    check(
      'subject_operations_target_check',
      sql`((length(target) >= 1) AND (length(target) <= 255))`
    ),
    check(
      'subject_operations_source_version_check',
      sql`((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))`
    ),
    check(
      'subject_operations_feed_entries_check',
      sql`(jsonb_typeof(feed_entries) = 'array'::text)`
    ),
    check('subject_operations_retention', sql`(expires_at = (created_at + '7 days'::interval))`),
    check(
      'subject_operations_request_digest_check',
      sql`((request_digest IS NULL) OR (octet_length(request_digest) = 32))`
    ),
  ]
);

export const codeAttestations = uts.table(
  'code_attestations',
  {
    codeHash: sha256('code_hash').primaryKey().notNull(),
    attestationType: attestationType('attestation_type'),
    keyId: sha256('key_id'),
    state: attestationState()
      .notNull()
      .default(sql`'verifying'::uts.attestation_state`),
    claimId: uuid('claim_id').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    foreignKey({
      columns: [table.codeHash],
      foreignColumns: [authorizationCodes.codeHash],
      name: 'code_attestations_code_hash_fkey',
    }).onDelete('cascade'),
    check(
      'code_attestations_settled_shape',
      sql`((state = 'verifying'::uts.attestation_state) = (settled_at IS NULL))`
    ),
    check(
      'code_attestations_type_shape',
      sql`((state = 'exempt'::uts.attestation_state) = (attestation_type IS NULL))`
    ),
    check(
      'code_attestations_key_shape',
      sql`
CASE
    WHEN (attestation_type IS NULL) THEN (key_id IS NULL)
    ELSE ((attestation_type = ANY (ARRAY[${sql.join(
      UTS_KEYLESS_ATTESTATION_TYPES.map(type => sql.raw(`'${type}'::uts.attestation_type`)),
      sql`, `
    )}])) = (key_id IS NULL))
END`
    ),
  ]
);

export const networkEmailCodeFailures = uts.table(
  'network_email_code_failures',
  {
    clientNetwork: inet('client_network').primaryKey().notNull(),
    failures: smallint().notNull(),
    windowStartedAt: timestamp('window_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
  },
  table => [
    index('network_email_code_failures_window_idx').using('btree', table.windowStartedAt),
    check(
      'network_email_code_failures_client_network_check',
      sql`(client_network = (network(client_network))::inet)`
    ),
    check(
      'network_email_code_failures_failures_check',
      sql`((failures >= 1) AND (failures <= ${sql.raw(String(NETWORK_EMAIL_CODE_MAX_FAILURES))}))`
    ),
  ]
);

/**
 * The emails one client network starts an hour (migration `network_email_sign_in_starts`): the
 * native email sign-in sends mail before anyone is signed in and without Turnstile, so each /24
 * (IPv4) or /48 (IPv6) network may start at most 30 an hour, whatever addresses it names.
 */
export const networkEmailSignInStarts = uts.table(
  'network_email_sign_in_starts',
  {
    clientNetwork: inet('client_network').primaryKey().notNull(),
    starts: smallint().notNull(),
    windowStartedAt: timestamp('window_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
  },
  table => [
    index('network_email_sign_in_starts_window_idx').using('btree', table.windowStartedAt),
    check(
      'network_email_sign_in_starts_client_network_check',
      sql`(client_network = (network(client_network))::inet)`
    ),
    check(
      'network_email_sign_in_starts_starts_check',
      sql`((starts >= 1) AND (starts <= ${sql.raw(String(NETWORK_EMAIL_START_MAX_STARTS))}))`
    ),
  ]
);

/**
 * The device-proof admission of the emails one client network starts (migration
 * `network_email_start_attestations`). The app reserves an attempt before verifying the
 * unauthenticated device proof. This counter is separate from `network_email_sign_in_starts`,
 * so a failed proof never spends a send the Turnstile-guarded
 * browser sign-in shares.
 */
export const networkEmailStartAttestations = uts.table(
  'network_email_start_attestations',
  {
    clientNetwork: inet('client_network').primaryKey().notNull(),
    attempts: smallint().notNull(),
    windowStartedAt: timestamp('window_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    /** The rolling 24-hour window; NULL with zero attempts means it has not started. */
    dayStartedAt: timestamp('day_started_at', { withTimezone: true, mode: 'string' }),
    dayAttempts: smallint('day_attempts')
      .notNull()
      .default(sql`0`),
  },
  table => [
    index('network_email_start_attestations_window_idx').using('btree', table.windowStartedAt),
    index('network_email_start_attestations_day_window_idx').using(
      'btree',
      table.dayStartedAt,
      table.windowStartedAt
    ),
    check(
      'network_email_start_attestations_client_network_check',
      sql`(client_network = (network(client_network))::inet)`
    ),
    check(
      'network_email_start_attestations_attempts_check',
      sql`((attempts >= 1) AND (attempts <= ${sql.raw(String(NETWORK_COUNTER_DB_MAX))}))`
    ),
  ]
);

/**
 * The project-wide daily Play Integrity decodes the unauthenticated native email start may spend
 * (migration `email_start_play_decode_budget`): Google's default 10,000 decodes a day are shared
 * with `POST /token`'s own, so the start is held to at most half of them, whatever isolates serve
 * it. `budget_day` is the Pacific calendar day Google's quota resets on (enforced by migration
 * `0162_email_start_pacific_calendar`).
 */
export const emailStartPlayDecodeBudget = uts.table(
  'email_start_play_decode_budget',
  {
    budgetDay: date('budget_day', { mode: 'string' }).primaryKey().notNull(),
    decodes: integer().notNull(),
  },
  () => [
    check(
      'email_start_play_decode_budget_decodes_check',
      sql`((decodes >= 1) AND (decodes <= ${sql.raw(String(EMAIL_START_PLAY_DAILY_BUDGET_DB_MAX))}))`
    ),
  ]
);

/**
 * The daily Play Integrity decodes one account, or the whole code exchange, may spend (migration
 * `wave2_audit_schema`). `day` is the Pacific day Google's quota resets on.
 */
export const playDecodeBudget = uts.table(
  'play_decode_budget',
  {
    scope: text().notNull(),
    key: text().notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    decodes: integer().notNull(),
  },
  table => [
    index('play_decode_budget_day_idx').using('btree', table.day),
    primaryKey({ columns: [table.scope, table.key, table.day], name: 'play_decode_budget_pkey' }),
    check('play_decode_budget_decodes_check', sql`(decodes > 0)`),
    check(
      'play_decode_budget_key_check',
      sql`(((scope = 'account'::text) AND ((length(key) >= 1) AND (length(key) <= 255))) OR ((scope = 'project'::text) AND (key = 'exchange'::text)))`
    ),
  ]
);

export const unconfirmedMailboxReceipts = uts.table(
  'unconfirmed_mailbox_receipts',
  {
    operationId: uuid('operation_id').primaryKey().notNull(),
    subject: accountId('subject').notNull(),
    effectDigest: sha256('effect_digest').notNull(),
    outcome: text().notNull(),
    mailboxAction: text('mailbox_action'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('unconfirmed_mailbox_receipts_expiry_idx').using('btree', table.expiresAt),
    index('unconfirmed_mailbox_receipts_subject_idx').using('btree', table.subject),
    check(
      'unconfirmed_mailbox_receipts_outcome_check',
      sql`(outcome = ANY (ARRAY['applied'::text, 'already_applied'::text, 'no_subject'::text, 'refused'::text]))`
    ),
    check(
      'unconfirmed_mailbox_receipts_mailbox_action_check',
      sql`(mailbox_action = ANY (ARRAY['confirm_with_existing_method'::text, 'assisted_recovery'::text]))`
    ),
  ]
);

export const authorityHolds = uts.table(
  'authority_holds',
  {
    intentId: uuid('intent_id').primaryKey().notNull(),
    subject: accountId('subject').notNull(),
    predecessorVersion: bigintString('predecessor_version').notNull(),
    lastVersion: bigintString('last_version').notNull(),
    batchDigest: sha256('batch_digest').notNull(),
    state: text().notNull(),
    appliedCount: integer('applied_count')
      .notNull()
      .default(sql`0`),
    savedStatus: accountStatus('saved_status'),
    savedBlockedAt: timestamp('saved_blocked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'string' }),
    recoveryRequired: boolean('recovery_required').notNull().default(false),
  },
  table => [
    index('authority_holds_committed_versions_idx')
      .using('btree', table.subject, table.lastVersion.desc().nullsFirst())
      .where(sql`(state = 'committed'::text)`),
    uniqueIndex('authority_holds_pending_subject_key')
      .using('btree', table.subject)
      .where(sql`(state = 'prepared'::text)`),
    check('authority_holds_predecessor_version_check', sql`(predecessor_version >= 0)`),
    check(
      'authority_holds_check',
      sql`((last_version >= (predecessor_version + 1)) AND (last_version <= '9007199254740991'::bigint))`
    ),
    check(
      'authority_holds_state_check',
      sql`(state = ANY (ARRAY['prepared'::text, 'committed'::text, 'aborted'::text]))`
    ),
    check(
      'authority_holds_check1',
      sql`((applied_count >= 0) AND (applied_count <= (last_version - predecessor_version)))`
    ),
    check('authority_holds_check2', sql`((state = 'prepared'::text) = (resolved_at IS NULL))`),
    check(
      'authority_holds_recovery_required_check',
      sql`((NOT recovery_required) OR (state = 'committed'::text))`
    ),
  ]
);

export const authorityHoldEffects = uts.table(
  'authority_hold_effects',
  {
    operationId: uuid('operation_id').primaryKey().notNull(),
    intentId: uuid('intent_id').notNull(),
    position: integer().notNull(),
    effectKind: text('effect_kind').notNull(),
    effectDigest: sha256('effect_digest').notNull(),
    settledResult: jsonb('settled_result'),
  },
  table => [
    foreignKey({
      columns: [table.intentId],
      foreignColumns: [authorityHolds.intentId],
      name: 'authority_hold_effects_intent_id_fkey',
    }),
    unique('authority_hold_effects_intent_id_position_key').on(table.intentId, table.position),
    check('authority_hold_effects_position_check', sql`(("position" >= 1) AND ("position" <= 64))`),
  ]
);

export const webAuthorityReadiness = uts.table(
  'web_authority_readiness',
  {
    environment: text().primaryKey().notNull(),
    freshUntil: timestamp('fresh_until', { withTimezone: true, mode: 'string' }).notNull(),
    generation: bigintString('generation')
      .notNull()
      .default(sql`0`),
  },
  () => [
    check(
      'web_authority_readiness_environment_check',
      sql`(environment = ANY (ARRAY['development'::text, 'staging'::text, 'production'::text]))`
    ),
    check(
      'web_authority_readiness_generation_check',
      sql`((generation >= 0) AND (generation <= '9007199254740991'::bigint))`
    ),
  ]
);

export const pendingMailboxMoves = uts.table(
  'pending_mailbox_moves',
  {
    subject: accountId('subject').primaryKey().notNull(),
    primaryEmail: email('primary_email').notNull(),
    sourceVersion: bigintString('source_version').notNull(),
  },
  table => [
    index('pending_mailbox_moves_email_idx').using('btree', table.primaryEmail),
    check(
      'pending_mailbox_moves_source_version_check',
      sql`((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))`
    ),
  ]
);

export const sessionIngestRuntimeParents = uts.table(
  'session_ingest_runtime_parents',
  {
    id: uuid().primaryKey().notNull(),
    kind: text().notNull(),
    environment: text().notNull(),
    accountId: accountId('account_id').notNull(),
    orgId: uuid('org_id'),
    rootSessionId: text('root_session_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('session_ingest_runtime_parents_account_idx').using('btree', table.accountId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'session_ingest_runtime_parents_account_id_fkey',
    }).onDelete('cascade'),
    check(
      'session_ingest_runtime_parents_kind_check',
      sql`(kind = ANY (ARRAY[${sql.join(
        SESSION_INGEST_RUNTIME_PARENT_KINDS.map(kind => textLiteral(kind)),
        sql`, `
      )}]))`
    ),
    check(
      'session_ingest_runtime_parents_environment_check',
      sql`(environment = ANY (ARRAY['production'::text, 'staging'::text, 'development'::text]))`
    ),
    check(
      'session_ingest_runtime_parents_root_session_id_check',
      sql`(root_session_id ~ ${textLiteral(rootSessionIdPattern)})`
    ),
    check('session_ingest_runtime_parents_lifetime', sql`(expires_at > created_at)`),
  ]
);

export const workflowGrants = uts.table(
  'workflow_grants',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    accountId: accountId('account_id').notNull(),
    purpose: text().notNull(),
    requestingWorkload: text('requesting_workload').notNull(),
    clientId: text('client_id').notNull(),
    allowedScopes: scopeSet('allowed_scopes').notNull(),
    orgId: uuid('org_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    status: grantStatus()
      .notNull()
      .default(sql`'active'::uts.grant_status`),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    sourceBound: boolean('source_bound').notNull().default(false),
    serverMigration: boolean('server_migration').notNull().default(false),
    /** The WorkOS connection and organization the SSO sign-in behind this grant proved. */
    ssoConnectionId: text('sso_connection_id'),
    ssoOrganizationId: text('sso_organization_id'),
    factoryBinding: jsonb('factory_binding'),
  },
  table => [
    index('workflow_grants_account_idx').using('btree', table.accountId),
    index('workflow_grants_org_account_active_idx')
      .using('btree', table.orgId, table.accountId)
      .where(sql`(status = 'active'::uts.grant_status)`),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'workflow_grants_account_id_fkey',
    }).onDelete('cascade'),
    check('workflow_grants_purpose_check', sql`(purpose ~ '^[a-z][a-z0-9-]{0,62}$'::text)`),
    check(
      'workflow_grants_requesting_workload_check',
      sql`(requesting_workload ~ '^[a-z][a-z0-9-]{0,62}$'::text)`
    ),
    check('workflow_grants_client_id_check', sql`(client_id = 'kilo-web'::text)`),
    check(
      'workflow_grants_status_shape',
      sql`(((status = 'active'::uts.grant_status) AND (revoked_at IS NULL)) OR ((status = 'revoked'::uts.grant_status) AND (revoked_at IS NOT NULL)))`
    ),
  ]
);

export const retiredSandboxSessions = uts.table(
  'retired_sandbox_sessions',
  {
    sandboxSessionId: text('sandbox_session_id').primaryKey().notNull(),
    authorizationId: text('authorization_id').notNull(),
    allocationId: text('allocation_id').notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  () => [
    check(
      'retired_sandbox_sessions_sandbox_session_id_check',
      sql`((length(sandbox_session_id) >= 1) AND (length(sandbox_session_id) <= 256))`
    ),
    check(
      'retired_sandbox_sessions_authorization_id_check',
      sql`((length(authorization_id) >= 1) AND (length(authorization_id) <= 256))`
    ),
    check(
      'retired_sandbox_sessions_allocation_id_check',
      sql`((length(allocation_id) >= 1) AND (length(allocation_id) <= 256))`
    ),
  ]
);

/**
 * The durable cancellation tombstone of one abandoned server-migration grant. The feed's
 * `revocations` entry expires with its 20-minute window, so a delayed mint more than that window
 * after the retirement would otherwise recreate the grant the backfill abandoned. A row here names
 * a grant id that must never exist for the account that abandoned it: the account binds the
 * tombstone, so a cancellation naming another account can never block the grant's real owner. No
 * foreign key holds the account, so the tombstone outlives an account deletion.
 */
export const retiredWorkflowMigrations = uts.table(
  'retired_workflow_migrations',
  {
    grantId: uuid('grant_id').notNull(),
    accountId: accountId('account_id').notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  table => [primaryKey({ columns: [table.grantId, table.accountId] })]
);

export const runtimeHandles = uts.table(
  'runtime_handles',
  {
    sandboxGrantId: uuid('sandbox_grant_id').primaryKey().notNull(),
    credentialHash: bytea('credential_hash').notNull(),
    binding: jsonb().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    foreignKey({
      columns: [table.sandboxGrantId],
      foreignColumns: [sandboxGrants.id],
      name: 'runtime_handles_sandbox_grant_id_fkey',
    }).onDelete('cascade'),
    index('runtime_handles_expires_idx').using('btree', table.expiresAt),
    unique('runtime_handles_credential_hash_key').on(table.credentialHash),
    check('runtime_handles_credential_hash_check', sql`(octet_length(credential_hash) = 32)`),
  ]
);

export const previewSessions = uts.table(
  'preview_sessions',
  {
    ticketHash: bytea('ticket_hash').primaryKey().notNull(),
    credentialHash: bytea('credential_hash').notNull(),
    binding: jsonb().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    foreignKey({
      columns: [table.ticketHash],
      foreignColumns: [tickets.ticketHash],
      name: 'preview_sessions_ticket_hash_fkey',
    }).onDelete('cascade'),
    unique('preview_sessions_credential_hash_key').on(table.credentialHash),
    check('preview_sessions_credential_hash_check', sql`(octet_length(credential_hash) = 32)`),
  ]
);

export const runtimeDelegationPepperGenerations = uts.table(
  'runtime_delegation_pepper_generations',
  {
    environment: text().primaryKey().notNull(),
    generation: integer().notNull(),
  },
  () => [
    check(
      'runtime_delegation_pepper_generations_environment_check',
      sql`(environment = ANY (ARRAY['production'::text, 'development'::text]))`
    ),
    check('runtime_delegation_pepper_generations_generation_check', sql`(generation > 0)`),
  ]
);

export const runtimeDelegationRevokedKeys = uts.table('runtime_delegation_revoked_keys', {
  kid: text().primaryKey().notNull(),
});

export const runtimeDelegations = uts.table(
  'runtime_delegations',
  {
    id: uuid().primaryKey().notNull(),
    actor: text().notNull(),
    environment: text().notNull(),
    accountId: text('account_id').notNull(),
    grantId: uuid('grant_id').notNull(),
    clientId: text('client_id').notNull(),
    orgId: uuid('org_id'),
    subjectScope: text('subject_scope').notNull(),
    subjectIssuedAt: timestamp('subject_issued_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    subjectTokenId: uuid('subject_token_id').notNull(),
    subjectKid: text('subject_kid').notNull(),
    scope: text().notNull(),
    deadline: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    pepperGeneration: integer('pepper_generation').notNull(),
    pepperTag: bytea('pepper_tag').notNull(),
  },
  table => [
    index('runtime_delegations_account_idx').using('btree', table.accountId),
    index('runtime_delegations_deadline_idx').using('btree', table.deadline),
    index('runtime_delegations_grant_idx').using('btree', table.grantId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'runtime_delegations_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.grantId],
      foreignColumns: [refreshGrants.id],
      name: 'runtime_delegations_grant_id_fkey',
    }).onDelete('cascade'),
    check(
      'runtime_delegations_scope_check',
      sql`(scope = ${textLiteral(UTS_RUNTIME_DELEGATION_SCOPES.targetScope)})`
    ),
    check('runtime_delegations_pepper_generation_check', sql`(pepper_generation > 0)`),
    check('runtime_delegations_pepper_tag_check', sql`(octet_length(pepper_tag) = 32)`),
    check(
      'runtime_delegations_actor_check',
      sql`(actor = ${textLiteral(UTS_RUNTIME_DELEGATION_ACTOR)})`
    ),
  ]
);

export const workSources = uts.table(
  'work_sources',
  {
    grantId: uuid('grant_id').primaryKey().notNull(),
    environment: text().notNull(),
    kind: text().notNull(),
    audience: text().notNull(),
    target: text().notNull(),
    principal: text().notNull(),
    ssoConnectionId: text('sso_connection_id'),
    ssoOrganizationId: text('sso_organization_id'),
    parentGrantId: uuid('parent_grant_id'),
    derivationScope: text('derivation_scope'),
  },
  table => [
    foreignKey({
      columns: [table.grantId],
      foreignColumns: [workflowGrants.id],
      name: 'work_sources_grant_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.parentGrantId],
      foreignColumns: [table.grantId],
      name: 'work_sources_parent_grant_id_fkey',
    }).onDelete('cascade'),
    unique('work_sources_parent_grant_id_target_derivation_scope_key').on(
      table.parentGrantId,
      table.target,
      table.derivationScope
    ),
    check(
      'work_sources_environment_check',
      sql`(environment = ANY (ARRAY['production'::text, 'staging'::text, 'development'::text]))`
    ),
    check(
      'work_sources_kind_check',
      sql`(kind = ANY (ARRAY['run'::text, 'installation'::text, 'sandbox'::text, 'root'::text]))`
    ),
    check('work_sources_audience_check', sql`(audience ~ '^[a-z][a-z0-9-]{0,62}$'::text)`),
    check(
      'work_sources_target_check',
      sql`(((char_length(target) >= 1) AND (char_length(target) <= 512)) AND (target !~ '[[:space:][:cntrl:]]'::text))`
    ),
    check(
      'work_sources_principal_check',
      sql`(principal = ANY (ARRAY['session'::text, 'security_actor'::text, 'webhook_bot'::text]))`
    ),
    check('work_sources_check', sql`((parent_grant_id IS NULL) = (derivation_scope IS NULL))`),
    check(
      'work_sources_check1',
      sql`((parent_grant_id IS NULL) OR ((kind <> 'root'::text) AND (parent_grant_id <> grant_id)))`
    ),
  ]
);

export const botRuntimeDelegations = uts.table(
  'bot_runtime_delegations',
  {
    id: uuid().primaryKey().notNull(),
    environment: text().notNull(),
    workGrantId: uuid('work_grant_id').notNull(),
    launchScope: text('launch_scope').notNull(),
    launchIssuedAt: timestamp('launch_issued_at', { withTimezone: true, mode: 'string' }).notNull(),
    launchKid: text('launch_kid').notNull(),
    deadline: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    pepperGeneration: integer('pepper_generation').notNull(),
    pepperTag: bytea('pepper_tag').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    automationSource: jsonb('automation_source'),
  },
  table => [
    index('bot_runtime_delegations_deadline_idx').using('btree', table.deadline),
    index('bot_runtime_delegations_work_grant_idx').using('btree', table.workGrantId),
    index('bot_runtime_delegations_automation_source_idx')
      .using(
        'btree',
        sql`((automation_source ->> 'subject'::text))`,
        sql`((automation_source ->> 'organizationId'::text))`
      )
      .where(sql`((revoked_at IS NULL) AND (automation_source IS NOT NULL))`),
    foreignKey({
      columns: [table.workGrantId],
      foreignColumns: [workSources.grantId],
      name: 'bot_runtime_delegations_work_grant_id_fkey',
    }).onDelete('cascade'),
    check(
      'bot_runtime_delegations_environment_check',
      sql`(environment = ANY (ARRAY['production'::text, 'development'::text]))`
    ),
    check('bot_runtime_delegations_pepper_generation_check', sql`(pepper_generation > 0)`),
    check('bot_runtime_delegations_pepper_tag_check', sql`(octet_length(pepper_tag) = 32)`),
  ]
);

export const worktreeRuntimeGrants = uts.table(
  'worktree_runtime_grants',
  {
    id: uuid().primaryKey().notNull(),
    accountId: accountId('account_id').notNull(),
    browserSessionId: uuid('browser_session_id').notNull(),
    orgId: uuid('org_id'),
    subjectIssuedAt: timestamp('subject_issued_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    subjectKid: text('subject_kid').notNull(),
    destination: jsonb().notNull(),
    binding: jsonb().notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'string' }).notNull(),
    deadline: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    uniqueIndex('worktree_runtime_grants_destination_idx').using(
      'btree',
      sql`((destination ->> 'destinationSessionId'::text))`
    ),
    index('worktree_runtime_grants_browser_session_idx').using('btree', table.browserSessionId),
    index('worktree_runtime_grants_account_org_idx').using('btree', table.accountId, table.orgId),
    index('worktree_runtime_grants_deadline_idx').using('btree', table.deadline),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'worktree_runtime_grants_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'worktree_runtime_grants_browser_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'worktree_grant_binding_coherent',
      sql`(((id = ((destination ->> 'grantId'::text))::uuid) AND ((account_id)::text = (destination ->> 'ownerId'::text)) AND (NOT (org_id IS DISTINCT FROM ((destination ->> 'organizationId'::text))::uuid)) AND (destination = (binding - ARRAY['sourceSessionId'::text, 'sourceKiloSessionId'::text, 'worktreeId'::text, 'operationKey'::text, 'allocationId'::text, 'payer'::text]))) IS TRUE)`
    ),
  ]
);

export const worktreeRuntimeGrantRevocations = uts.table('worktree_runtime_grant_revocations', {
  id: uuid().primaryKey().notNull(),
  binding: jsonb().notNull(),
});

export const workspaceSidebarGrants = uts.table(
  'workspace_sidebar_grants',
  {
    id: uuid().primaryKey().notNull(),
    authorizationId: uuid('authorization_id').notNull(),
    accountId: accountId('account_id').notNull(),
    browserSessionId: uuid('browser_session_id').notNull(),
    orgId: uuid('org_id'),
    subjectIssuedAt: timestamp('subject_issued_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    subjectKid: text('subject_kid').notNull(),
    parentBinding: jsonb('parent_binding').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('workspace_sidebar_grants_browser_session_idx').using('btree', table.browserSessionId),
    index('workspace_sidebar_grants_account_org_idx').using('btree', table.accountId, table.orgId),
    index('workspace_sidebar_grants_expires_idx').using('btree', table.expiresAt),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'workspace_sidebar_grants_account_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.browserSessionId],
      foreignColumns: [browserSessions.id],
      name: 'workspace_sidebar_grants_browser_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'sidebar_grant_binding_coherent',
      sql`(((id = ((parent_binding ->> 'grantId'::text))::uuid) AND (authorization_id = ((parent_binding ->> 'authorizationId'::text))::uuid) AND ((account_id)::text = (parent_binding ->> 'ownerId'::text)) AND (NOT (org_id IS DISTINCT FROM ((parent_binding ->> 'organizationId'::text))::uuid))) IS TRUE)`
    ),
    unique('workspace_sidebar_grants_authorization_id_key').on(table.authorizationId),
  ]
);

export const workspaceSidebarGrantRevocations = uts.table(
  'workspace_sidebar_grant_revocations',
  {
    id: uuid().primaryKey().notNull(),
    parentBinding: jsonb('parent_binding').notNull(),
  },
  () => [
    check(
      'workspace_sidebar_grant_revocations_parent_binding_check',
      sql`(jsonb_typeof(parent_binding) = 'object'::text)`
    ),
    check(
      'sidebar_revocation_binding_coherent',
      sql`((((parent_binding ->> 'grantId'::text) = (id)::text) AND (jsonb_typeof((parent_binding -> 'authorizationId'::text)) = 'string'::text) AND (jsonb_typeof((parent_binding -> 'ownerId'::text)) = 'string'::text)) IS TRUE)`
    ),
  ]
);

export const dpopProofs = uts.table(
  'dpop_proofs',
  {
    jkt: sha256('jkt').notNull(),
    jti: text().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('dpop_proofs_expires_idx').using('btree', table.expiresAt),
    primaryKey({ columns: [table.jkt, table.jti], name: 'dpop_proofs_pkey' }),
    check('dpop_proofs_jti_check', sql`((length(jti) >= 16) AND (length(jti) <= 128))`),
  ]
);

/**
 * Processed upstream OIDC Back-Channel Logout Token receipts (`jti` replay protection + feed replay).
 * Write-once by `uts_app` (`INSERT` only, no `UPDATE`) and retained until `expires_at` (`exp + 5s`).
 */
export const backchannelLogoutTokens = uts.table(
  'backchannel_logout_tokens',
  {
    issuer: text().notNull(),
    clientId: text('client_id').notNull(),
    jti: text().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    feedEntries: jsonb('feed_entries')
      .$type<FeedEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  table => [
    primaryKey({
      columns: [table.issuer, table.clientId, table.jti],
      name: 'backchannel_logout_tokens_pkey',
    }),
    index('backchannel_logout_tokens_expires_idx').using('btree', table.expiresAt),
    check(
      'backchannel_logout_tokens_issuer_check',
      sql`((length(issuer) >= 1) AND (length(issuer) <= 2048))`
    ),
    check(
      'backchannel_logout_tokens_client_id_check',
      sql`((length(client_id) >= 1) AND (length(client_id) <= 512))`
    ),
    check(
      'backchannel_logout_tokens_jti_check',
      sql`((length(jti) >= 1) AND (length(jti) <= 512))`
    ),
    check(
      'backchannel_logout_tokens_feed_entries_check',
      sql`(jsonb_typeof(feed_entries) = 'array'::text)`
    ),
  ]
);

/**
 * Short-lived RFC 9126 Pushed Authorization Requests (`POST /par`). `request_hash` is the SHA-256
 * of the 43-char opaque URI token (`urn:ietf:params:oauth:request_uri:<token>`). `consumed_at` is
 * set once atomically on `/authorize` resolution; expired rows are pruned by `maintainOAuthRows`.
 */
export const pushedAuthorizationRequests = uts.table(
  'pushed_authorization_requests',
  {
    requestHash: sha256('request_hash').primaryKey(),
    clientId: text('client_id').notNull(),
    params: text().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  table => [
    index('pushed_authorization_requests_expires_idx').using('btree', table.expiresAt),
    check(
      'pushed_authorization_requests_client_id_check',
      sql`((length(client_id) >= 1) AND (length(client_id) <= 2048))`
    ),
    check(
      'pushed_authorization_requests_params_check',
      sql`((length(params) >= 1) AND (length(params) <= 3072))`
    ),
  ]
);

export const botRuntimeStops = uts.table(
  'bot_runtime_stops',
  {
    environment: text().notNull(),
    id: uuid().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('bot_runtime_stops_expires_idx').using('btree', table.expiresAt),
    primaryKey({ columns: [table.environment, table.id], name: 'bot_runtime_stops_pkey' }),
    check(
      'bot_runtime_stops_environment_check',
      sql`(environment = ANY (ARRAY['production'::text, 'development'::text]))`
    ),
  ]
);

export const knownDevices = uts.table(
  'known_devices',
  {
    accountId: accountId('account_id').notNull(),
    deviceKey: sha256('device_key').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'string' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('known_devices_last_seen_idx').using('btree', table.lastSeenAt),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'known_devices_account_id_fkey',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.accountId, table.deviceKey], name: 'known_devices_pkey' }),
    check('known_devices_seen_order', sql`(first_seen_at <= last_seen_at)`),
  ]
);

export const knownNetworks = uts.table(
  'known_networks',
  {
    accountId: accountId('account_id').notNull(),
    networkKey: text('network_key').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'string' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('known_networks_last_seen_idx').using('btree', table.lastSeenAt),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [accounts.id],
      name: 'known_networks_account_id_fkey',
    }).onDelete('cascade'),
    primaryKey({ columns: [table.accountId, table.networkKey], name: 'known_networks_pkey' }),
    check(
      'known_networks_network_key_check',
      sql`(network_key ~ '^(as[0-9]{1,10}|net:[0-9a-f.:]{1,45}/(24|48))$'::text)`
    ),
    check('known_networks_seen_order', sql`(first_seen_at <= last_seen_at)`),
  ]
);

export const credentialRemovalFences = uts.table(
  'credential_removal_fences',
  {
    subject: accountId('subject').notNull(),
    targetRef: sha256('target_ref').notNull(),
    effectiveRef: sha256('effective_ref'),
    sourceVersion: bigintString('source_version').notNull(),
    legacyClass: text('legacy_class'),
  },
  table => [
    primaryKey({
      columns: [table.subject, table.targetRef],
      name: 'credential_removal_fences_pkey',
    }),
    check(
      'credential_removal_fences_source_version_check',
      sql`((source_version >= 0) AND (source_version <= '9007199254740991'::bigint))`
    ),
    check(
      'credential_removal_fences_legacy_class_check',
      sql`(legacy_class = ANY (ARRAY['passkey'::text, 'sso'::text]))`
    ),
  ]
);

export const noticeAttempts = uts.table(
  'notice_attempts',
  {
    noticeId: uuid('notice_id').notNull(),
    round: smallint().notNull(),
    position: smallint().notNull(),
    channel: noticeChannel().notNull(),
    outcome: noticeAttemptOutcome().notNull(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    foreignKey({
      columns: [table.noticeId],
      foreignColumns: [notices.id],
      name: 'notice_attempts_notice_id_fkey',
    }).onDelete('cascade'),
    primaryKey({
      columns: [table.noticeId, table.round, table.position],
      name: 'notice_attempts_pkey',
    }),
    unique('notice_attempts_channel_once').on(table.noticeId, table.round, table.channel),
    check(
      'notice_attempts_round_check',
      sql`((round >= 1) AND (round <= ${sql.raw(String(UTS_NOTICE_DELIVERY_MAX_ROUNDS))}))`
    ),
    check('notice_attempts_position_check', sql`(("position" >= 1) AND ("position" <= 2))`),
    check('notice_attempts_channel_check', sql`(channel <> 'in_app'::uts.notice_channel)`),
  ]
);

export const emailCodeLimits = uts.table(
  'email_code_limits',
  {
    purpose: emailCodePurpose().notNull(),
    emailHash: sha256('email_hash').notNull(),
    hourStartedAt: timestamp('hour_started_at', { withTimezone: true, mode: 'string' }).notNull(),
    sentInHour: smallint('sent_in_hour')
      .notNull()
      .default(sql`0`),
    dayStartedAt: timestamp('day_started_at', { withTimezone: true, mode: 'string' }).notNull(),
    failuresInDay: smallint('failures_in_day')
      .notNull()
      .default(sql`0`),
    status: emailCodeLimitStatus()
      .notNull()
      .default(sql`'open'::uts.email_code_limit_status`),
    stoppedUntil: timestamp('stopped_until', { withTimezone: true, mode: 'string' }),
    linksInHour: smallint('links_in_hour')
      .notNull()
      .default(sql`0`),
  },
  table => [
    index('email_code_limits_day_idx').using('btree', table.dayStartedAt),
    primaryKey({ columns: [table.purpose, table.emailHash], name: 'email_code_limits_pkey' }),
    check(
      'email_code_limits_sent_in_hour_check',
      sql`((sent_in_hour >= 0) AND (sent_in_hour <= ${sql.raw(String(EMAIL_START_MAX_SENDS_PER_HOUR))}))`
    ),
    check('email_code_limits_failures_in_day_check', sql`(failures_in_day >= 0)`),
    check(
      'email_code_limits_status_shape',
      sql`(((status = 'open'::uts.email_code_limit_status) AND (stopped_until IS NULL)) OR ((status = 'stopped'::uts.email_code_limit_status) AND (purpose = 'sign_in'::uts.email_code_purpose) AND (stopped_until IS NOT NULL)))`
    ),
    check(
      'email_code_limits_links_in_hour_check',
      sql`((links_in_hour >= 0) AND (links_in_hour <= ${sql.raw(String(EMAIL_START_MAX_LINKS_PER_HOUR))}))`
    ),
  ]
);

export const discordRunStreams = uts.table(
  'discord_run_streams',
  {
    runId: uuid('run_id').primaryKey().notNull(),
    reference: uuid().notNull().defaultRandom(),
    kiloSessionId: text('kilo_session_id').notNull(),
    payerId: text('payer_id').notNull(),
    payerOrg: uuid('payer_org'),
  },
  table => [
    foreignKey({
      columns: [table.runId],
      foreignColumns: [botRuntimeDelegations.id],
      name: 'discord_run_streams_run_id_fkey',
    }).onDelete('cascade'),
    unique('discord_run_streams_reference_key').on(table.reference),
  ]
);

export const discordRunStreamTickets = uts.table(
  'discord_run_stream_tickets',
  {
    ticketHash: bytea('ticket_hash').primaryKey().notNull(),
    runId: uuid('run_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    supersededAt: timestamp('superseded_at', { withTimezone: true, mode: 'string' }),
  },
  table => [
    index('discord_run_stream_ticket_run_idx').using('btree', table.runId, table.expiresAt),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [discordRunStreams.runId],
      name: 'discord_run_stream_tickets_run_id_fkey',
    }).onDelete('cascade'),
    check('discord_run_stream_tickets_ticket_hash_check', sql`(octet_length(ticket_hash) = 32)`),
    check(
      'discord_run_stream_tickets_terminal_shape',
      sql`(num_nonnulls(consumed_at, superseded_at) <= 1)`
    ),
  ]
);

export const oidcTrustPolicies = uts.table(
  'oidc_trust_policies',
  {
    id: uuid().primaryKey().notNull().defaultRandom(),
    orgId: uuid('org_id').notNull(),
    botUserId: text('bot_user_id').notNull(),
    name: text().notNull(),
    issuer: text().notNull(),
    audience: text(),
    subjectPattern: text('subject_pattern').notNull(),
    extraClaims: jsonb('extra_claims')
      .notNull()
      .default(sql`'{}'::jsonb`),
    maxTtlSeconds: integer('max_ttl_seconds').notNull().default(UTS_OIDC_DEFAULT_TTL_SECONDS),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokedBy: text('revoked_by'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    status: text()
      .notNull()
      .default(sql`'active'::text`),
    gatePassId: uuid('gate_pass_id'),
    gatePassAction: gatedAction('gate_pass_action')
      .notNull()
      .default(sql`'oidc_policy_create'::uts.gated_action`),
  },
  table => [
    foreignKey({
      columns: [table.gatePassId, table.createdBy, table.gatePassAction],
      foreignColumns: [gatePasses.id, gatePasses.accountId, gatePasses.action],
      name: 'oidc_trust_policies_gate_pass_fkey',
    }).onDelete('set null'),
    unique('oidc_trust_policies_gate_pass_key').on(table.gatePassId),
    index('oidc_trust_policies_org_bot_active_idx')
      .using('btree', table.orgId, table.botUserId)
      .where(sql`(status = 'active'::text)`),
    index('oidc_trust_policies_bot_issuer_active_idx')
      .using('btree', table.botUserId, table.issuer)
      .where(sql`(status = 'active'::text)`),
    index('oidc_trust_policies_org_created_idx').using('btree', table.orgId, table.createdAt),
    index('oidc_trust_policies_creator_active_idx')
      .using('btree', table.createdBy)
      .where(sql`(status = 'active'::text)`),
    index('oidc_trust_policies_org_created_active_idx')
      .using('btree', table.orgId, table.createdAt.desc().nullsFirst())
      .where(sql`(status = 'active'::text)`),
    check('oidc_trust_policies_name_check', sql`((length(name) >= 1) AND (length(name) <= 100))`),
    check(
      'oidc_trust_policies_issuer_check',
      sql`((length(issuer) >= 8) AND (length(issuer) <= 512))`
    ),
    check(
      'oidc_trust_policies_audience_check',
      sql`((audience IS NULL) OR ((length(audience) >= 1) AND (length(audience) <= 512)))`
    ),
    check(
      'oidc_trust_policies_subject_pattern_check',
      sql`((length(subject_pattern) >= 1) AND (length(subject_pattern) <= 255))`
    ),
    check(
      'oidc_trust_policies_max_ttl_seconds_check',
      sql`((max_ttl_seconds >= ${sql.raw(String(UTS_OIDC_MIN_TTL_SECONDS))}) AND (max_ttl_seconds <= ${sql.raw(String(UTS_OIDC_MAX_TTL_SECONDS))}))`
    ),
    check(
      'oidc_trust_policies_bot_user_id_check',
      sql`((length(bot_user_id) >= 1) AND (length(bot_user_id) <= 128))`
    ),
    check(
      'oidc_trust_policies_created_by_check',
      sql`((length(created_by) >= 1) AND (length(created_by) <= 128))`
    ),
    check(
      'oidc_trust_policies_revoked_by_check',
      sql`((revoked_by IS NULL) OR ((length(revoked_by) >= 1) AND (length(revoked_by) <= 128)))`
    ),
    check(
      'oidc_trust_policies_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'revoked'::text]))`
    ),
    check(
      'oidc_trust_policies_revocation_shape_check',
      sql`(((status = 'active'::text) AND (revoked_at IS NULL) AND (revoked_by IS NULL)) OR ((status = 'revoked'::text) AND (revoked_at IS NOT NULL) AND (revoked_by IS NOT NULL)))`
    ),
    check(
      'oidc_trust_policies_gate_pass_action_check',
      sql`(gate_pass_action = 'oidc_policy_create'::uts.gated_action)`
    ),
  ]
);

/** Every table holding a `gate_pass_id` foreign key to `uts.gate_passes` for retention provenance. */
export const GATE_PASS_PROVENANCE_TABLES: readonly (readonly [PgTable, PgColumn])[] = [
  [passkeyCredentials, passkeyCredentials.gatePassId],
  [personalAccessTokens, personalAccessTokens.gatePassId],
  [orgBotKeys, orgBotKeys.gatePassId],
  [oidcTrustPolicies, oidcTrustPolicies.gatePassId],
  [ciTrustPolicies, ciTrustPolicies.gatePassId],
  [thirdPartyConsents, thirdPartyConsents.gatePassId],
  [deviceCodes, deviceCodes.gatePassId],
  [signInMethods, signInMethods.gatePassId],
  [signInFlows, signInFlows.gatePassId],
];

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  inet,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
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
import * as tables from './tables';

export * from './tables';

const utsRead = pgSchema('uts_read');

// The audit table is partitioned. Kit must not describe it as a plain table or own its children.
export const auditEvents = tables.uts.table(
  'audit_events',
  {
    id: bigintString('id').generatedAlwaysAsIdentity({ name: 'audit_events_id_seq' }),
    txid: xid8('txid')
      .notNull()
      .default(sql`pg_current_xact_id()`),
    shard: smallint()
      .notNull()
      .generatedAlwaysAs(sql`((id % (8)::bigint))::smallint`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    eventId: uuid('event_id').notNull(),
    eventType: text('event_type').notNull(),
    accountId: text('account_id'),
    event: jsonb().notNull(),
  },
  table => [
    primaryKey({ name: 'audit_events_pkey', columns: [table.id, table.createdAt] }),
    index('audit_events_relay_idx').on(table.shard, table.txid, table.id),
    check(
      'audit_events_no_credential',
      sql`(((event)::text !~ 'kilo_(pat|rt|bot)_[A-Za-z0-9_-]{16,}'::text) AND ((event)::text !~ 'eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.'::text) AND (COALESCE(account_id, ''::text) !~ '^[^@[:space:]/:]+@[^@[:space:]/:]+\\.[^@[:space:]/:]+$'::text) AND (COALESCE((event #>> '{data,actor,id}'::text[]), ''::text) !~ '^[^@[:space:]/:]+@[^@[:space:]/:]+\\.[^@[:space:]/:]+$'::text))`
    ),
    check(
      'audit_events_event_type_check',
      sql`(event_type ~ '^ai\\.kilo\\.uts(\\.[a-z0-9_]+)+$'::text)`
    ),
    check(
      'audit_events_account_id_check',
      sql`((length(account_id) >= 1) AND (length(account_id) <= 255))`
    ),
    check(
      'audit_events_envelope',
      sql`((uts.is_audit_event(event) AND ((event ->> 'id'::text) = (event_id)::text) AND ((event ->> 'type'::text) = event_type) AND (octet_length((event)::text) <= 8192)) IS TRUE)`
    ),
  ]
);

export const ciTrustPoliciesView = utsRead
  .view('ci_trust_policies', {
    id: uuid(),
    accountId: accountId('account_id'),
    orgId: uuid('org_id'),
    repository: text(),
    repositoryId: bigintString('repository_id'),
    refPattern: text('ref_pattern'),
    environment: text(),
    audience: audience('audience'),
    scopes: scopeSet('scopes'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
    status: tables.credentialStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const orgMembershipsView = utsRead
  .view('org_memberships', {
    orgId: uuid('org_id'),
    accountId: accountId('account_id'),
    role: tables.orgRole(),
    status: tables.membershipStatus(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const ssoConnectionsView = utsRead
  .view('sso_connections', {
    id: uuid(),
    orgId: uuid('org_id'),
    status: tables.ssoConnectionStatus(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const ssoDomainsView = utsRead
  .view('sso_domains', {
    id: uuid(),
    orgId: uuid('org_id'),
    domain: text(),
    status: tables.ssoDomainStatus(),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'string' }),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const orgSsoPoliciesView = utsRead
  .view('org_sso_policies', {
    orgId: uuid('org_id'),
    enforcement: tables.ssoEnforcement(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const accountsView = utsRead
  .view('accounts', {
    id: accountId('id'),
    primaryEmail: email('primary_email'),
    status: tables.accountStatus(),
    blockedAt: timestamp('blocked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const signInMethodsView = utsRead
  .view('sign_in_methods', {
    id: uuid(),
    accountId: accountId('account_id'),
    provider: tables.signInProvider(),
    verifiedEmail: email('verified_email'),
    ssoConnectionId: uuid('sso_connection_id'),
    addedAt: timestamp('added_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const passkeysView = utsRead
  .view('passkeys', {
    id: uuid(),
    accountId: accountId('account_id'),
    name: text(),
    aaguid: uuid(),
    backupEligible: boolean('backup_eligible'),
    backedUp: boolean('backed_up'),
    addedAt: timestamp('added_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const browserSessionsView = utsRead
  .view('browser_sessions', {
    id: uuid(),
    accountId: accountId('account_id'),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }),
    amr: tables.authMethod('amr'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    userAgent: text('user_agent'),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    status: tables.sessionStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: tables.revokeReason('revoke_reason'),
  })
  .existing();

export const deviceSessionsView = utsRead
  .view('device_sessions', {
    id: uuid(),
    accountId: accountId('account_id'),
    clientClass: tables.clientClass('client_class'),
    deviceLabel: text('device_label'),
    platform: text(),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'string' }),
    amr: tables.authMethod('amr'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    status: tables.sessionStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: tables.revokeReason('revoke_reason'),
  })
  .existing();

export const refreshGrantsView = utsRead
  .view('refresh_grants', {
    id: uuid(),
    accountId: accountId('account_id'),
    deviceSessionId: uuid('device_session_id'),
    clientId: clientId('client_id'),
    clientClass: tables.clientClass('client_class'),
    allowedScopes: scopeSet('allowed_scopes'),
    orgId: uuid('org_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    status: tables.grantStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokeReason: tables.revokeReason('revoke_reason'),
  })
  .existing();

export const thirdPartyGrantsView = utsRead
  .view('third_party_grants', {
    id: uuid(),
    accountId: accountId('account_id'),
    clientId: clientId('client_id'),
    clientName: text('client_name'),
    scopes: scopeSet('scopes'),
    orgId: uuid('org_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    status: tables.grantStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const thirdPartyConsentsView = utsRead
  .view('third_party_consents', {
    id: uuid(),
    accountId: accountId('account_id'),
    clientId: clientId('client_id'),
    clientName: text('client_name'),
    orgId: uuid('org_id'),
    scopes: scopeSet('scopes'),
    grantedAt: timestamp('granted_at', { withTimezone: true, mode: 'string' }),
    status: tables.credentialStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const personalAccessTokensView = utsRead
  .view('personal_access_tokens', {
    id: uuid(),
    accountId: accountId('account_id'),
    name: text(),
    lastFour: text('last_four'),
    audience: audience('audience'),
    scope: scope('scope'),
    orgId: uuid('org_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    lastUsedCountry: countryCode('last_used_country'),
    status: tables.credentialStatus(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const orgBotKeysView = utsRead
  .view('org_bot_keys', {
    id: uuid(),
    orgId: uuid('org_id'),
    createdBy: accountId('created_by'),
    name: text(),
    lastFour: text('last_four'),
    audience: audience('audience'),
    scope: scope('scope'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    status: tables.botKeyStatus(),
    flaggedAt: timestamp('flagged_at', { withTimezone: true, mode: 'string' }),
    keptBy: accountId('kept_by'),
    keptAt: timestamp('kept_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    revokedBy: accountId('revoked_by'),
  })
  .existing();

export const noticesView = utsRead
  .view('notices', {
    id: uuid(),
    accountId: accountId('account_id'),
    kind: tables.noticeKind(),
    details: jsonb(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }),
    delivery: tables.noticeDelivery(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'string' }),
    failedAt: timestamp('failed_at', { withTimezone: true, mode: 'string' }),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const noticeAttemptsView = utsRead
  .view('notice_attempts', {
    noticeId: uuid('notice_id'),
    round: smallint(),
    position: smallint(),
    channel: tables.noticeChannel(),
    outcome: tables.noticeAttemptOutcome(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true, mode: 'string' }),
  })
  .existing();

export const signInsView = utsRead
  .view('sign_ins', {
    id: uuid(),
    accountId: accountId('account_id'),
    sessionKind: tables.signInSessionKind('session_kind'),
    browserSessionId: uuid('browser_session_id'),
    deviceSessionId: uuid('device_session_id'),
    signedInAt: timestamp('signed_in_at', { withTimezone: true, mode: 'string' }),
    amr: tables.authMethod('amr'),
    deviceLabel: text('device_label'),
    platform: text(),
    asn: integer(),
    country: countryCode('country'),
    city: text(),
    newDevice: boolean('new_device'),
    newNetwork: boolean('new_network'),
    noticeId: uuid('notice_id'),
  })
  .existing();

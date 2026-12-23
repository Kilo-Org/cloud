import {
  KILO_WEB_CLIENT_ID,
  UTS_CREDENTIAL_CREATES_PER_HOUR,
  UTS_CREDENTIAL_LIVE_LIMIT,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  audienceOfScope,
  requestedPatScopes,
} from '@kilocode/uts-contracts';
import { and, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { byteaParameter, recentSignInInterval } from '../bff/session-queries';
import {
  noPersonalGrantSso,
  personalGrantSsoDecision,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import { advisoryLockSql } from '../db/advisory-locks';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { gatePasses, notices, orgBotKeys, personalAccessTokens, revocations } from '../db/schema';
import { credentialCreatedKey } from '../notices/store';
import {
  createOidcTrustPolicy,
  oidcTrustPolicyExists,
  prepareOidcTrustPolicyInput,
  revokeOidcTrustPolicy,
  type StoredOidcTrustPolicy,
} from '../oidc-exchange/store';
import { StatementFeedEntriesSchema } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import { tierBChecks } from '../signin/gates-store';
import { type OrgAuthority, proofMatches } from '../sso-authority/ports';
import { lockAccount, lockOrganizationAuthorityShared } from '../subjects/authority-locks';
import { botKeyLivenessSql } from '../subjects/predicates';
import { assertMembershipAuthorityFence, originalConnectionLive } from '../subjects/selected-sso';
import { serviceAccountUnblocked } from '../subjects/service-account';
import { claimDeniedAudit } from '../token/denied-audit';
import { accountSession, lockAccountSession, type CredentialHolder } from './credential-reads';
import type {
  AccountSession,
  BotKeyActionInput,
  CreateBotKeyInput,
  CreateBotKeyResult,
  CreateOidcPolicyInput,
  CreateOidcPolicyResult,
  CreatePatInput,
  CreatePatResult,
  KeepBotKeyResult,
  RevokeBotKeyResult,
  RevokeOidcPolicyInput,
  RevokeOidcPolicyResult,
  RevokePatInput,
  RevokeResult,
} from './store';

const now = sql`now()`;
const pats = personalAccessTokens;
const keys = orgBotKeys;
const CreatedRow = z.object({ id: z.uuid(), createdAt: z.string(), expiresAt: z.string() });
const QuotaCounts = z.object({ live: z.number(), recent: z.number() });
type Holder = CredentialHolder;
type Action = 'pat_create' | 'bot_key_create' | 'bot_key_keep' | 'oidc_policy_create';
type GateCheck = 'recent_sign_in' | 'passkey';

function validateLifetime(days: number) {
  if (!Number.isInteger(days) || days < 1 || days > UTS_CREDENTIAL_MAX_LIFETIME_DAYS) {
    throw new IdentityStoreError('permanent', {
      sqlState: '22023',
      table: undefined,
      constraint: undefined,
      systemCode: undefined,
    });
  }
}

/**
 * Whether the caller may act for an organization. Only the web BFF mints or changes an
 * organization credential: it checks the person's effective membership against Web's own records,
 * which UTS no longer mirrors. A CLI or mobile token that names an organization is refused here,
 * so no client can reach an organization action without the BFF's check.
 */
function bffOrgAuthority(holder: Holder): boolean {
  return holder.clientId === KILO_WEB_CLIENT_ID;
}

async function auditGateRefusal(
  tx: UtsDb,
  input: Pick<CreatePatInput, 'environment' | keyof AccountSession>,
  holder: Holder,
  action: Action
) {
  const browser = holder.browserSessionId !== null;
  if (!(await claimDeniedAudit(tx, browser ? 'confidential_web' : 'first_party', input.grantId)))
    return;
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.gate.refused',
    classUid: 3001,
    activityId: 99,
    outcome: 'denied',
    outcomeDetail: 'fresh sign-in required',
    accountId: input.accountId,
    attributes: {
      action,
      tier: 'b',
      clientId: await auditClientId(holder.clientId),
      ...(browser ? { sessionId: input.grantId } : { grantId: input.grantId }),
    },
  });
}

async function insertPass(
  tx: UtsDb,
  accountId: string,
  holder: Holder,
  action: Action,
  checks: GateCheck[]
) {
  const { rows } = await tx.execute(sql`
    insert into ${gatePasses} (account_id, browser_session_id, device_session_id, tier, action,
      satisfied_by, expires_at, status, consumed_at)
    values (${accountId}, ${holder.browserSessionId}, ${holder.deviceSessionId}, 'b', ${action},
      ${`{${checks.join(',')}}`}::uts.gate_check[], now() + ${recentSignInInterval}, 'consumed', now())
    returning id
  `);
  return z.object({ id: z.uuid() }).parse(rows[0]).id;
}

async function recordCreate(
  tx: UtsDb,
  input: CreatePatInput | CreateBotKeyInput,
  holder: Holder,
  kind: 'pat' | 'bot_key',
  row: z.infer<typeof CreatedRow>,
  gatePassId: string,
  gateChecks: GateCheck[],
  ssoOrg?: string | null
): Promise<{
  outcome: 'created';
  id: string;
  createdAt: Date;
  expiresAt: Date;
  ssoOrg?: string | null;
}> {
  const { environment, accountId, orgId, scope, grantId, lifetimeDays, tokenHash } = input;
  const ref = byteaParameter(tokenHash).toString('base64url', 0, 6);
  const expiresAt = new Date(row.expiresAt);
  const key = credentialCreatedKey(kind, row.id);
  const identifier =
    key.credential === 'pat'
      ? { patId: key.patId }
      : key.credential === 'bot_key'
        ? { botKeyId: key.botKeyId }
        : { policyId: key.policyId };
  const eventId = await writeAuditEvent(tx, {
    environment,
    type: `ai.kilo.uts.${kind}.created`,
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId,
    attributes: {
      ...identifier,
      org: orgId,
      ...(kind === 'pat' ? { patRef: ref } : { botKeyRef: ref }),
      audience: audienceOfScope(scope),
      scope,
      ...('scopes' in input && input.scopes !== undefined ? { scopes: [...input.scopes] } : {}),
      ...(kind === 'pat' && ssoOrg ? { ssoOrg } : {}),
      expiresAt: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      lifetimeDays,
      grantId,
      clientId: await auditClientId(holder.clientId),
      gatePassId,
      gateChecks,
    },
  });
  const details = { ...key, ...(kind === 'pat' ? { scope } : { org: orgId }) };
  await tx.execute(sql`
    insert into ${notices} (account_id, kind, audit_event_id, details)
    values (${accountId}, 'credential_created', ${eventId}, ${JSON.stringify(details)}::jsonb)
  `);
  return {
    outcome: 'created',
    id: row.id,
    createdAt: new Date(row.createdAt),
    expiresAt,
    ...(kind === 'pat' ? { ssoOrg: ssoOrg ?? null } : {}),
  };
}

export async function createPat(
  tx: UtsDb,
  input: CreatePatInput,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null,
  authorityVersion?: number,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<CreatePatResult> {
  validateLifetime(input.lifetimeDays);
  const { accountId, orgId, name, tokenHash, lastFour, lifetimeDays } = input;
  if (orgId !== null) await lockOrganizationAuthorityShared(tx, orgId);
  const [account] = await lockAccount(tx, accountId, 'no key update');
  if (account?.status !== 'active') return { outcome: 'invalid_session' };
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return { outcome: 'invalid_session' };
  if (orgId !== null && !bffOrgAuthority(held)) return { outcome: 'org_denied' };
  const proof = {
    connection: held.selectedSsoConnection,
    organization: held.selectedSsoOrganization,
  };
  if (orgId === null) {
    const effectivePersonal =
      personal === noPersonalGrantSso && sessionSso !== undefined
        ? { ...personal, sessionSso }
        : personal;
    const decision = personalGrantSsoDecision(effectivePersonal, proof, {
      flow: 'pat_create',
      clientKind: 'first_party',
      grantId: input.grantId,
    });
    if (!decision.ok) {
      return {
        outcome: decision.reason === 'original_connection' ? 'invalid_session' : 'org_sso_required',
      };
    }
  } else if (!originalConnectionLive(sessionSso, proof)) {
    return { outcome: 'invalid_session' };
  }
  // Fence the prefetched membership admission inside the transaction, after the blocking locks:
  // a prepared hold or a subject operation newer than the admission's version refuses retryable
  // instead of minting an org-bound PAT for a since-removed member.
  if (orgId !== null) await assertMembershipAuthorityFence(tx, accountId, authorityVersion);
  // The Tier B gate is read only after the blocking locks above, against the held session and
  // the wall clock now: a check taken before a long lock wait could pass on a sign-in that has
  // since aged out, or on a session revoked while this statement waited.
  const checks = await tierBChecks(tx, accountId, held.browserSessionId, held.deviceSessionId);
  if (!checks) return { outcome: 'invalid_session' };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required' };
  if (checks.length === 0) {
    await auditGateRefusal(tx, input, held, 'pat_create');
    return { outcome: 'gate_required' };
  }
  const { rows: quotaRows } = await tx.execute(sql`
    select
      (select count(*)::int from (
        select 1 from ${pats}
        where ${pats.accountId} = ${accountId}
          and ${pats.status} = 'active'
          and ${pats.expiresAt} > ${now}
        limit ${UTS_CREDENTIAL_LIVE_LIMIT}
      ) live) as live,
      (select count(*)::int from (
        select 1 from ${pats}
        where ${pats.accountId} = ${accountId}
          and ${pats.createdAt} > now() - interval '1 hour'
        limit ${UTS_CREDENTIAL_CREATES_PER_HOUR}
      ) recent) as recent
  `);
  const counts = QuotaCounts.parse(quotaRows[0]);
  if (counts.live >= UTS_CREDENTIAL_LIVE_LIMIT) return { outcome: 'limit_reached' };
  if (counts.recent >= UTS_CREDENTIAL_CREATES_PER_HOUR) return { outcome: 'rate_limited' };
  const patScopes = requestedPatScopes(input);
  // Stamp WorkOS SSO provenance ONLY when `patAdmission` verified a live SSO authority for `orgId`
  // via `proofMatches` above, so a session signed into Org A never stamps Org A's WorkOS ID onto
  // a PAT bound to a non-SSO Org B.
  const ssoOrganizationId =
    authority !== null && orgId !== null ? held.selectedSsoOrganization : null;
  const ssoConnectionId = authority !== null && orgId !== null ? held.selectedSsoConnection : null;
  const gatePassId = await insertPass(tx, accountId, held, 'pat_create', checks);
  const { rows } = await tx.execute(sql`
    insert into ${pats} (account_id, org_id, sso_organization_id, sso_connection_id, name,
      token_hash, last_four, scope, scopes, audience, gate_pass_id, expires_at)
    values (${accountId}, ${orgId}, ${ssoOrganizationId}, ${ssoConnectionId}, ${name},
      ${byteaParameter(tokenHash)}, ${lastFour}, ${patScopes[0]},
      ${`{${patScopes.join(',')}}`}::text[], ${audienceOfScope(patScopes[0])},
      ${gatePassId}, now() + make_interval(days => ${lifetimeDays}))
    returning id, created_at::text as "createdAt", expires_at::text as "expiresAt"
  `);
  return recordCreate(
    tx,
    { ...input, scope: patScopes[0], scopes: patScopes },
    held,
    'pat',
    CreatedRow.parse(rows[0]),
    gatePassId,
    checks,
    ssoOrganizationId
  );
}

export async function createBotKey(
  tx: UtsDb,
  input: CreateBotKeyInput,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null,
  authorityVersion?: number,
  botMembershipOk = true,
  botAuthorityVersion?: number
): Promise<CreateBotKeyResult> {
  validateLifetime(input.lifetimeDays);
  const { accountId, orgId, name, tokenHash, lastFour, scope, lifetimeDays } = input;
  await lockOrganizationAuthorityShared(tx, orgId);
  await lockAccount(tx, accountId, 'key share');
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return { outcome: 'invalid_session' };
  if (!bffOrgAuthority(held)) return { outcome: 'not_org_admin' };
  if (
    !originalConnectionLive(sessionSso, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session' };
  // See `createPat`: fence the prefetched admin admission after the blocking locks.
  await assertMembershipAuthorityFence(tx, accountId, authorityVersion);
  // See `createPat`: the Tier B gate is read after the blocking locks, on the held session.
  const checks = await tierBChecks(tx, accountId, held.browserSessionId, held.deviceSessionId);
  if (!checks) return { outcome: 'invalid_session' };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required' };
  if (checks.length === 0) {
    await auditGateRefusal(tx, input, held, 'bot_key_create');
    return { outcome: 'gate_required' };
  }
  if (!botMembershipOk) return { outcome: 'bot_user_not_found' };
  if (input.botUserId !== undefined && input.botUserId !== null) {
    await assertMembershipAuthorityFence(tx, input.botUserId, botAuthorityVersion);
    if (!(await serviceAccountUnblocked(tx, input.botUserId))) {
      return { outcome: 'bot_user_not_found' };
    }
  }
  await tx.execute(
    sql`select ${advisoryLockSql('orgBotKeys', sql`${orgId}::uuid::text`, 'exclusive')}`
  );
  const { rows: quotaRows } = await tx.execute(sql`
    select
      (select count(*)::int from (
        select 1 from ${keys}
        where ${keys.orgId} = ${orgId}
          and ${botKeyLivenessSql(
            {
              status: keys.status,
              expiresAt: keys.expiresAt,
              flaggedAt: keys.flaggedAt,
            },
            now
          )}
        limit ${UTS_CREDENTIAL_LIVE_LIMIT}
      ) live) as live,
      (select count(*)::int from (
        select 1 from ${keys}
        where ${keys.orgId} = ${orgId}
          and ${keys.createdAt} > now() - interval '1 hour'
        limit ${UTS_CREDENTIAL_CREATES_PER_HOUR}
      ) recent) as recent
  `);
  const counts = QuotaCounts.parse(quotaRows[0]);
  if (counts.live >= UTS_CREDENTIAL_LIVE_LIMIT) return { outcome: 'limit_reached' };
  if (counts.recent >= UTS_CREDENTIAL_CREATES_PER_HOUR) return { outcome: 'rate_limited' };
  const gatePassId = await insertPass(tx, accountId, held, 'bot_key_create', checks);
  const { rows } = await tx.execute(sql`
    insert into ${keys} (org_id, name, created_by, token_hash, last_four, scope, audience, gate_pass_id, expires_at, bot_user_id)
    values (${orgId}, ${name}, ${accountId}, ${byteaParameter(tokenHash)}, ${lastFour}, ${scope},
      ${audienceOfScope(scope)}, ${gatePassId}, now() + make_interval(days => ${lifetimeDays}), ${input.botUserId ?? null})
    returning id, created_at::text as "createdAt", expires_at::text as "expiresAt"
  `);
  return recordCreate(tx, input, held, 'bot_key', CreatedRow.parse(rows[0]), gatePassId, checks);
}

async function recordRevocation(
  tx: UtsDb,
  input: RevokePatInput | BotKeyActionInput,
  hash: Buffer
) {
  const { environment, accountId, grantId } = input;
  const kind = 'patId' in input ? 'pat' : 'bot_key';
  const id = 'patId' in input ? input.patId : input.keyId;
  const ref = hash.toString('base64url', 0, 6);
  const { rows } = await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values (${kind}, ${id}, now() + interval '15 minutes')
    on conflict (kind, subject_id) do nothing
    returning kind, subject_id as id, null as revoked_before,
      floor(extract(epoch from revoked_at) * 1000)::float8 as revoked_at,
      floor(extract(epoch from feed_expires_at) * 1000)::float8 as expires_at
  `);
  await writeAuditEvent(tx, {
    environment,
    type: `ai.kilo.uts.${kind}.revoked`,
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId,
    attributes: {
      grantId,
      ...('patId' in input
        ? { patId: id, patRef: ref, reason: 'user_revoke' }
        : { botKeyId: id, botKeyRef: ref, org: input.orgId, reason: 'org_admin_revoke' }),
    },
  });
  return StatementFeedEntriesSchema.parse(rows);
}

export async function revokePat(
  tx: UtsDb,
  input: RevokePatInput,
  sessionSso?: OrgAuthority | null
): Promise<RevokeResult> {
  // Lock the account and the authorizing session, then check it under the locks: a session
  // revoked concurrently with this delete must not still authorize it (as `revokeBotKey` does).
  await lockAccount(tx, input.accountId, 'key share');
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return { outcome: 'invalid_session', feedEntries: [] };
  if (
    !originalConnectionLive(sessionSso, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session', feedEntries: [] };
  const owns = and(
    eq(pats.id, input.patId),
    eq(pats.accountId, input.accountId),
    input.orgId === null ? undefined : eq(pats.orgId, input.orgId)
  );
  const [revoked] = await tx
    .update(pats)
    .set({ status: 'revoked', revokedAt: now, revokeReason: 'user_revoke' })
    .where(and(owns, eq(pats.status, 'active')))
    .returning({ hash: pats.tokenHash });
  if (revoked)
    return { outcome: 'revoked', feedEntries: await recordRevocation(tx, input, revoked.hash) };
  const [existing] = await tx.select({ id: pats.id }).from(pats).where(owns);
  return existing
    ? { outcome: 'already_revoked', feedEntries: await liveFeedEntries(tx, 'pat', input.patId) }
    : { outcome: 'not_found', feedEntries: [] };
}

export async function revokeBotKey(
  tx: UtsDb,
  input: BotKeyActionInput,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null,
  authorityVersion?: number
): Promise<RevokeBotKeyResult> {
  await lockOrganizationAuthorityShared(tx, input.orgId);
  await lockAccount(tx, input.accountId, 'key share');
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return { outcome: 'invalid_session', feedEntries: [] };
  if (!bffOrgAuthority(held)) return { outcome: 'not_org_admin', feedEntries: [] };
  if (
    !originalConnectionLive(sessionSso, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session', feedEntries: [] };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required', feedEntries: [] };
  await assertMembershipAuthorityFence(tx, input.accountId, authorityVersion);
  const owns = and(eq(keys.id, input.keyId), eq(keys.orgId, input.orgId));
  const [revoked] = await tx
    .update(keys)
    .set({ status: 'revoked', revokedAt: now, revokedBy: input.accountId })
    .where(and(owns, ne(keys.status, 'revoked')))
    .returning({ hash: keys.tokenHash });
  if (revoked)
    return { outcome: 'revoked', feedEntries: await recordRevocation(tx, input, revoked.hash) };
  const [existing] = await tx.select({ id: keys.id }).from(keys).where(owns);
  return existing
    ? { outcome: 'already_revoked', feedEntries: await liveFeedEntries(tx, 'bot_key', input.keyId) }
    : { outcome: 'not_found', feedEntries: [] };
}

export async function keepBotKey(
  tx: UtsDb,
  input: BotKeyActionInput,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null,
  authorityVersion?: number
): Promise<KeepBotKeyResult> {
  const { environment, accountId, orgId, grantId, keyId } = input;
  const [holder] = await accountSession(tx, input).limit(1);
  if (!holder) return 'invalid_session';
  if (!bffOrgAuthority(holder)) return 'not_org_admin';
  if (
    !originalConnectionLive(sessionSso, {
      connection: holder.selectedSsoConnection,
      organization: holder.selectedSsoOrganization,
    })
  )
    return 'invalid_session';
  const checks = await tierBChecks(tx, accountId, holder.browserSessionId, holder.deviceSessionId);
  // No session to check (ended, or neither kind): the caller signs in again, not a step-up.
  if (checks === null) return 'invalid_session';
  if (!checks.length) {
    await auditGateRefusal(tx, input, holder, 'bot_key_keep');
    return 'gate_required';
  }
  // Check the caller's session proof before touching the key row so a caller without the proof
  // learns nothing about the organization's keys, then lock the key BEFORE locking the session
  // row so concurrent revocations on the session cannot deadlock with a waiter on the key.
  await lockOrganizationAuthorityShared(tx, orgId);
  const [account] = await lockAccount(tx, accountId, 'key share');
  if (account?.status !== 'active') return 'invalid_session';
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: holder.selectedSsoConnection,
      organization: holder.selectedSsoOrganization,
    })
  )
    return 'org_sso_required';
  const [key] = await tx
    .select({ status: keys.status, hash: keys.tokenHash, createdBy: keys.createdBy })
    .from(keys)
    .where(and(eq(keys.id, keyId), eq(keys.orgId, orgId)))
    .for('update');
  if (!key) return 'not_found';
  if (key.status !== 'flagged') return 'not_flagged';
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return 'invalid_session';
  if (
    !originalConnectionLive(sessionSso, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return 'invalid_session';
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return 'org_sso_required';
  // Keeping a key extends a credential on the prefetched admin admission: fence it after the
  // blocking locks, as a create does.
  await assertMembershipAuthorityFence(tx, accountId, authorityVersion);
  // The Tier B gate is re-read after every blocking lock, on the held session and the wall
  // clock now (the early check above only keeps an ungated caller from learning key state):
  // a gate that aged out while the key or session lock waited must not keep the key.
  const freshChecks = await tierBChecks(tx, accountId, held.browserSessionId, held.deviceSessionId);
  if (freshChecks === null) return 'invalid_session';
  if (!freshChecks.length) {
    await auditGateRefusal(tx, input, held, 'bot_key_keep');
    return 'gate_required';
  }
  // on the locks above never saves a key whose 168 hours ended meanwhile.
  const [kept] = await tx
    .update(keys)
    .set({ status: 'kept', keptBy: accountId, keptAt: now })
    .where(
      and(
        eq(keys.id, keyId),
        botKeyLivenessSql(
          {
            status: keys.status,
            expiresAt: keys.expiresAt,
            flaggedAt: keys.flaggedAt,
          },
          sql`clock_timestamp()`
        )
      )
    )
    .returning({ id: keys.id });
  if (!kept) return 'lapsed';
  await writeAuditEvent(tx, {
    environment,
    type: 'ai.kilo.uts.bot_key.kept',
    classUid: 6003,
    activityId: 3,
    outcome: 'success',
    accountId,
    attributes: {
      botKeyId: keyId,
      botKeyRef: key.hash.toString('base64url', 0, 6),
      org: orgId,
      createdBy: key.createdBy,
      grantId,
      clientId: await auditClientId(holder.clientId),
      gateChecks: freshChecks,
    },
  });
  return 'kept';
}

export async function createOidcPolicy(
  tx: UtsDb,
  input: CreateOidcPolicyInput,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null,
  authorityVersion?: number,
  botMembershipOk = true,
  botAuthorityVersion?: number
): Promise<CreateOidcPolicyResult> {
  const { accountId, orgId } = input;
  await lockOrganizationAuthorityShared(tx, orgId);
  await lockAccount(tx, accountId, 'key share');
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return { outcome: 'invalid_session' };
  if (!bffOrgAuthority(held)) return { outcome: 'not_org_admin' };
  if (
    !originalConnectionLive(sessionSso, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session' };
  await assertMembershipAuthorityFence(tx, accountId, authorityVersion);
  // The Tier B gate is read after the blocking locks, on the held session and the wall clock
  // now, matching the other credential creates.
  const checks = await tierBChecks(tx, accountId, held.browserSessionId, held.deviceSessionId);
  if (!checks) return { outcome: 'invalid_session' };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required' };
  if (checks.length === 0) {
    await auditGateRefusal(tx, input, held, 'oidc_policy_create');
    return { outcome: 'gate_required' };
  }
  if (!botMembershipOk) return { outcome: 'bot_user_not_found' };
  await assertMembershipAuthorityFence(tx, input.botUserId, botAuthorityVersion);
  if (!(await serviceAccountUnblocked(tx, input.botUserId))) {
    return { outcome: 'bot_user_not_found' };
  }
  const prepared = prepareOidcTrustPolicyInput({
    orgId,
    botUserId: input.botUserId,
    name: input.name,
    issuer: input.issuer,
    audience: input.audience,
    subjectPattern: input.subjectPattern,
    extraClaims: input.extraClaims,
    maxTtlSeconds: input.maxTtlSeconds,
    createdBy: accountId,
  });
  const gatePassId = await insertPass(tx, accountId, held, 'oidc_policy_create', checks);
  const policy = await createOidcTrustPolicy(tx, { ...prepared, gatePassId });
  await recordOidcPolicyCreated(tx, input, held, policy, gatePassId, checks);
  return { outcome: 'created', policy };
}

async function recordOidcPolicyCreated(
  tx: UtsDb,
  input: CreateOidcPolicyInput,
  holder: Holder,
  policy: StoredOidcTrustPolicy,
  gatePassId: string,
  gateChecks: GateCheck[]
) {
  const eventId = await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.oidc_policy.created',
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId: input.accountId,
    attributes: {
      policyId: policy.id,
      org: input.orgId,
      botUserId: policy.botUserId,
      name: policy.name,
      issuer: policy.issuer,
      grantId: input.grantId,
      clientId: await auditClientId(holder.clientId),
      gatePassId,
      gateChecks,
    },
  });
  const key = credentialCreatedKey('oidc_policy', policy.id);
  await tx.execute(sql`
    insert into ${notices} (account_id, kind, audit_event_id, details)
    values (${input.accountId}, 'credential_created', ${eventId},
      ${JSON.stringify({ ...key, org: input.orgId })}::jsonb)
  `);
}

export async function revokeOidcPolicy(
  tx: UtsDb,
  input: RevokeOidcPolicyInput,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null,
  authorityVersion?: number
): Promise<RevokeOidcPolicyResult> {
  const { accountId, orgId, policyId } = input;
  await lockOrganizationAuthorityShared(tx, orgId);
  await lockAccount(tx, accountId, 'key share');
  await lockAccountSession(tx, input);
  const [held] = await accountSession(tx, input).limit(1);
  if (!held) return { outcome: 'invalid_session', feedEntries: [] };
  if (!bffOrgAuthority(held)) return { outcome: 'not_org_admin', feedEntries: [] };
  if (
    !originalConnectionLive(sessionSso, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session', feedEntries: [] };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: held.selectedSsoConnection,
      organization: held.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required', feedEntries: [] };
  await assertMembershipAuthorityFence(tx, accountId, authorityVersion);
  const feedEntries = await revokeOidcTrustPolicy(tx, { orgId, policyId, revokedBy: accountId });
  if (feedEntries === null) {
    return (await oidcTrustPolicyExists(tx, { orgId, policyId }))
      ? { outcome: 'already_revoked', feedEntries: await liveFeedEntries(tx, 'grant', policyId) }
      : { outcome: 'not_found', feedEntries: [] };
  }
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.oidc_policy.revoked',
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId,
    attributes: {
      policyId,
      org: orgId,
      grantId: input.grantId,
      clientId: await auditClientId(held.clientId),
      reason: 'org_admin_revoke',
    },
  });
  return { outcome: 'revoked', feedEntries };
}

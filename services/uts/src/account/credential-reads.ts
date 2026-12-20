import { UTS_BOT_KEY_FLAGGED_GRACE_HOURS } from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, isNotNull, ne, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { authMethod } from '../db/tables';
import {
  accounts,
  browserSessions,
  deviceSessions,
  orgBotKeys,
  personalAccessTokens,
  refreshGrants,
  revocations,
  runtimeDelegationRevokedKeys,
} from '../db/schema';
import type { AccountSession } from './store';
import { type OrgAuthority, proofMatches } from '../sso-authority/ports';
import { originalConnectionLive } from '../subjects/selected-sso';

const AuthMethods = z.array(z.enum(authMethod.enumValues)).nullable();
const now = sql`now()`;
type AuthMethod = (typeof deviceSessions.$inferSelect)['amr'][number];
export type CredentialHolder = {
  amr: AuthMethod[] | null;
  clientId: string;
  deviceSessionId: string | null;
  browserSessionId: string | null;
  selectedSsoConnection: string | null;
  selectedSsoOrganization: string | null;
  selectedSsoActivation: string | null;
};

/**
 * Locks the row the caller's session names, so a concurrent revocation either commits before the
 * lock or waits for the statement that holds it. A keep that waits on a bot key then re-reads the
 * session through `accountSession` and refuses when the revocation got there first.
 */
export async function lockAccountSession(
  db: UtsDb,
  { accountId, grantId }: Pick<AccountSession, 'accountId' | 'grantId'>
) {
  await db.execute(sql`
    with grant_lock as materialized (
      select id from ${refreshGrants}
      where id = ${grantId} and account_id = ${accountId}
      for share
    ), browser_lock as materialized (
      select id from ${browserSessions}
      where id = ${grantId} and account_id = ${accountId}
      for share
    )
    select
      (select id from grant_lock) as grant_id,
      (select id from browser_lock) as browser_id
  `);
}

/**
 * The session the caller's token names is not a session while the token's signing key is revoked:
 * an emergency removal stands even after its 24-hour key-set hold, so the tombstone row (kept for
 * good) and the feed's `kid` entry both refuse the token here, whatever the session's own state.
 */
export function tokenKidLive(db: UtsDb, kid: string) {
  return [
    notExists(
      db
        .select({ kid: runtimeDelegationRevokedKeys.kid })
        .from(runtimeDelegationRevokedKeys)
        .where(eq(runtimeDelegationRevokedKeys.kid, kid))
    ),
    notExists(
      db
        .select({ id: revocations.id })
        .from(revocations)
        .where(and(eq(revocations.kind, 'kid'), eq(revocations.subjectId, kid)))
    ),
  ];
}

export function accountSession(db: UtsDb, { accountId, grantId, kid }: AccountSession) {
  return db
    .select({
      amr: sql`${deviceSessions.amr}`
        .mapWith(value => AuthMethods.parse(deviceSessions.amr.mapFromDriverValue(value)))
        .as('amr'),
      clientId: refreshGrants.clientId,
      deviceSessionId: sql<string | null>`${deviceSessions.id}`.as('device_session_id'),
      browserSessionId: sql<string | null>`NULL::uuid`.as('browser_session_id'),
      selectedSsoConnection: refreshGrants.selectedSsoConnection,
      selectedSsoOrganization: refreshGrants.selectedSsoOrganization,
      selectedSsoActivation: refreshGrants.selectedSsoActivation,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(
      and(
        eq(refreshGrants.id, grantId),
        eq(refreshGrants.accountId, accountId),
        eq(refreshGrants.status, 'active'),
        gt(refreshGrants.expiresAt, now),
        gt(refreshGrants.idleExpiresAt, now),
        eq(deviceSessions.status, 'active'),
        eq(accounts.status, 'active'),
        ...tokenKidLive(db, kid)
      )
    )
    .unionAll(
      db
        .select({
          amr: browserSessions.handleAmr,
          clientId: sql<string>`'kilo-web'`.as('client_id'),
          deviceSessionId: sql<string | null>`NULL::uuid`.as('device_session_id'),
          browserSessionId: sql<string | null>`${browserSessions.id}`.as('browser_session_id'),
          selectedSsoConnection: sql<string | null>`${browserSessions.ssoConnectionId}`.as(
            'selected_sso_connection'
          ),
          selectedSsoOrganization: sql<string | null>`${browserSessions.ssoOrganizationId}`.as(
            'selected_sso_organization'
          ),
          selectedSsoActivation: sql<string | null>`${browserSessions.selectedSsoActivation}`.as(
            'selected_sso_activation'
          ),
        })
        .from(browserSessions)
        .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
        .where(
          and(
            eq(browserSessions.id, grantId),
            eq(browserSessions.accountId, accountId),
            isNotNull(browserSessions.handleHash),
            eq(browserSessions.status, 'active'),
            gt(browserSessions.idleExpiresAt, now),
            gt(browserSessions.expiresAt, now),
            eq(accounts.status, 'active'),
            sql`(${accounts.revokedBefore} >= ${browserSessions.handleIssuedAt}) IS NOT TRUE`,
            notExists(
              db
                .select({ one: sql`1` })
                .from(revocations)
                .where(
                  and(
                    eq(revocations.kind, 'subject'),
                    eq(revocations.subjectId, accountId),
                    sql`${revocations.revokedBefore} >= ${browserSessions.handleIssuedAt}`
                  )
                )
            ),
            ...tokenKidLive(db, kid)
          )
        )
    );
}

/**
 * The live session, its original WorkOS connection, and its active PATs in one statement and one
 * snapshot. Callers that resolve the connection authority themselves use this to avoid a second
 * session read; the row is absent when the session itself is not live.
 */
export async function readPatsWithProof(
  db: UtsDb,
  input: AccountSession & { orgId: string | null }
) {
  const session = db.$with('holder').as(accountSession(db, input));
  const pats = personalAccessTokens;
  const scope = input.orgId === null ? sql`` : sql`and ${pats.orgId} = ${input.orgId}::uuid`;
  const [row] = await db
    .with(session)
    .select({
      selectedSsoConnection: session.selectedSsoConnection,
      selectedSsoOrganization: session.selectedSsoOrganization,
      pats: sql<unknown>`coalesce((select jsonb_agg(jsonb_build_object(
      'id', ${pats.id}, 'name', ${pats.name}, 'audience', ${pats.audience},
      'scope', ${pats.scope}, 'scopes', coalesce(${pats.scopes}, ARRAY[${pats.scope}::text]), 'org', ${pats.orgId},
      'sso_org', ${pats.ssoOrganizationId}, 'last_four', ${pats.lastFour},
      'created_at', ${pats.createdAt}, 'expires_at', ${pats.expiresAt}, 'last_used_at', ${pats.lastUsedAt}
    ) order by ${pats.createdAt} desc) from ${pats}
    where ${pats.accountId} = ${input.accountId} and ${pats.status} = 'active'
      and ${pats.expiresAt} > now() ${scope}), '[]'::jsonb)`,
    })
    .from(session)
    .limit(1);
  return row;
}

export async function readPats(
  db: UtsDb,
  input: AccountSession & { orgId: string | null },
  sessionSso?: OrgAuthority | null
) {
  // The holder's original WorkOS connection must still be live, exactly as the issuer read
  // enforces for the browser session itself; projecting it from the same holder CTE keeps
  // session liveness, SSO proof, and PAT listing in one statement and one snapshot.
  const row = await readPatsWithProof(db, input);
  if (row === undefined) return undefined;
  if (
    sessionSso !== undefined &&
    !originalConnectionLive(sessionSso, {
      connection: row.selectedSsoConnection,
      organization: row.selectedSsoOrganization,
    })
  )
    return undefined;
  return { pats: row.pats };
}

/** What a bot-key list answered: the keys, or the caller the session or policy refused. */
export type BotKeyRead =
  | { outcome: 'listed'; keys: unknown }
  | { outcome: 'invalid_session' }
  | { outcome: 'org_sso_required' };

/** What a session validation answered: live under a matching SSO proof, or its refusal. */
export type OrgSessionCheck =
  | { outcome: 'valid' }
  | { outcome: 'invalid_session' }
  | { outcome: 'org_sso_required' };

/**
 * Whether the caller's session is live, its original WorkOS connection is still live, and an
 * organization whose live policy requires SSO receives a session that carries its proof. Read-only:
 * callers that only need authorization (OIDC policies) pay for one session lookup, without locking
 * session rows or reading the organization's bot keys.
 */
export async function validateOrgSession(
  db: UtsDb,
  input: AccountSession,
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null
): Promise<OrgSessionCheck> {
  const [holder] = await accountSession(db, input).limit(1);
  if (holder === undefined) return { outcome: 'invalid_session' };
  if (
    !originalConnectionLive(sessionSso, {
      connection: holder.selectedSsoConnection,
      organization: holder.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session' };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: holder.selectedSsoConnection,
      organization: holder.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required' };
  return { outcome: 'valid' };
}

/**
 * The live organization bot keys of the caller's organization. The caller's own session proves
 * the request: a revoked or expired session, or a blocked account, is refused here, and an
 * organization whose live policy requires SSO refuses a session that does not carry its proof.
 * The caller's live organization role is checked before this statement (`account/store.ts`).
 */
export async function readBotKeys(
  db: UtsDb,
  input: AccountSession & { orgId: string },
  authority: OrgAuthority | null,
  sessionSso?: OrgAuthority | null
): Promise<BotKeyRead> {
  // Lock the authorizing session for the transaction, then read the holder and the live bot
  // keys in one statement under that lock: a revocation either commits before the lock (the
  // holder read refuses) or waits for this transaction, so the live-session check and the
  // bot-key query cannot be split by a concurrent sign-out.
  await lockAccountSession(db, input);
  const session = db.$with('holder').as(accountSession(db, input));
  const keys = orgBotKeys;
  const live = and(
    eq(keys.orgId, input.orgId),
    ne(keys.status, 'revoked'),
    gt(keys.expiresAt, now),
    or(
      inArray(keys.status, ['active', 'kept']),
      and(
        eq(keys.status, 'flagged'),
        gt(keys.flaggedAt, sql`now() - make_interval(hours => ${UTS_BOT_KEY_FLAGGED_GRACE_HOURS})`)
      )
    )
  );
  const [row] = await db
    .with(session)
    .select({
      selectedSsoConnection: session.selectedSsoConnection,
      selectedSsoOrganization: session.selectedSsoOrganization,
      keys: sql<unknown>`coalesce((select jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', ${keys.id}, 'org', ${keys.orgId}, 'name', ${keys.name}, 'audience', ${keys.audience},
        'scope', ${keys.scope}, 'last_four', ${keys.lastFour}, 'created_by', ${keys.createdBy}, 'bot_user_id', ${keys.botUserId},
        'created_at', ${keys.createdAt}, 'expires_at', ${keys.expiresAt}, 'status', ${keys.status},
        'flagged_at', ${keys.flaggedAt}, 'stops_at', case when ${keys.status} = 'flagged'
          then ${keys.flaggedAt} + make_interval(hours => ${UTS_BOT_KEY_FLAGGED_GRACE_HOURS}) end, 'kept_by', ${keys.keptBy}, 'kept_at', ${keys.keptAt}
      )) || jsonb_build_object('last_used_at', ${keys.lastUsedAt}) order by ${keys.createdAt} desc)
      from ${keys} where ${live}), '[]'::jsonb)`,
    })
    .from(session)
    .limit(1);
  if (row === undefined) return { outcome: 'invalid_session' };
  if (
    !originalConnectionLive(sessionSso, {
      connection: row.selectedSsoConnection,
      organization: row.selectedSsoOrganization,
    })
  )
    return { outcome: 'invalid_session' };
  if (
    authority !== null &&
    !proofMatches(authority, {
      connection: row.selectedSsoConnection,
      organization: row.selectedSsoOrganization,
    })
  )
    return { outcome: 'org_sso_required' };
  return { outcome: 'listed', keys: row.keys };
}

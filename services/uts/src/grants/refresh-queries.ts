import {
  UTS_ACCOUNT_AUDIENCE,
  UTS_MAX_TOKENS_PER_CALL,
  type UtsOrgRole,
  grantCoversScope,
  isOidcScope,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  dpopProofs,
  pushedAuthorizationRequests,
  refreshGrants as refreshGrantsTable,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies as thirdPartyGrantFamiliesTable,
  thirdPartyRefreshTokens as thirdPartyRefreshTokensTable,
  thirdPartyRotatedTokens,
} from '../db/schema';
import type { JtiUse } from '../bff/client-auth';
import { DPOP_REPLAY_LIFETIME_SECONDS, type DpopProof } from '../oauth/dpop';
import { roleAllowsScope } from '../scopes/policy';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import { preparedHoldAccountMaskSql, refreshGrantLivenessSql } from '../subjects/predicates';
import {
  authorityAnswerVersion,
  authorityVersionFenceSql,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
} from '../subjects/selected-sso';
import { allowsRefreshGrant } from '../third-party/store';

export { FIRST_PARTY_REFRESH_LIFETIMES } from './refresh-lifetimes';

/**
 * How long a first-party refresh or introspection waits for another transaction's row lock on
 * the grant: long enough for a normal concurrent refresh or revocation (tens of milliseconds) to
 * commit, short enough that a stalled transaction still fails closed with a retryable `55P03`.
 */
export const REFRESH_GRANT_LOCK_TIMEOUT_MS = 500;

const refreshGrants = alias(refreshGrantsTable, 'grant_row');
const thirdPartyGrantFamilies = alias(thirdPartyGrantFamiliesTable, 'family');
const thirdPartyRefreshTokens = alias(thirdPartyRefreshTokensTable, 'token');

/**
 * The account and its active membership of `orgId`, without any SSO judgement: an SSO sign-in for
 * another organization cannot stand in for this one, so callers verify the selected organization's
 * authority through `browserSessionSatisfiesOrgSso` (a browser session) or
 * `selectedOrgAuthorityIsCurrent` (a stored proof). Both come from the authority read the caller
 * hoisted before its transaction.
 */
export async function grantAuthority(
  tx: UtsDb,
  accountId: string,
  authority: OrgAuthorityAnswer | null
) {
  // Version fence: a subject operation newer than the prefetched answer refuses retryable. The
  // correlated EXISTS rides the account read, so both run in one round trip.
  const [account] = await tx
    .select({
      status: accounts.status,
      fenced: authorityVersionFenceSql(accountId, authorityAnswerVersion(authority)),
    })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (account?.fenced === true) orgAuthorityUnavailable();
  return {
    active: account?.status === 'active' && orgAuthorityIsMember(authority),
    role: orgAuthorityRole(authority),
  };
}

export type ScopedRefresh = {
  scopes: readonly string[] | null;
  resources: readonly string[] | null;
};

/** Why a token scope selection was refused with `invalid_scope`. */
export type InvalidScopeReason =
  | 'scope_empty'
  | 'scope_limit_exceeded'
  | 'scope_duplicate'
  | 'scope_not_granted'
  | 'scope_role_denied';

/** Every internal reason a first-party refresh can refuse with `invalid_scope`. */
export type RefreshInvalidScopeReason =
  | InvalidScopeReason
  | 'silent_org_grant_missing_prereq'
  | 'silent_org_scope_required'
  | 'silent_org_scope_not_allowed'
  | 'silent_org_scope_not_granted';

export function selectTokenScopes(
  allowed: string[],
  { scopes, resources }: ScopedRefresh,
  role?: UtsOrgRole | null,
  onInvalidScope?: (reason: InvalidScopeReason) => void
):
  | { outcome: 'ok'; scopes: string[]; audiences: string[] }
  | { outcome: 'invalid_scope' | 'invalid_target' } {
  const chosen =
    scopes === null
      ? resources === null
        ? allowed
        : allowed.filter(
            scope => isOidcScope(scope) || resources.includes(scope.slice(0, scope.indexOf(':')))
          )
      : [...scopes];
  const audiences = chosen.map(scope => scope.slice(0, scope.indexOf(':')));
  // An OIDC scope rides beside the resources the other scopes name, and satisfies the issuer's
  // own `uts` audience when that resource is named.
  const targeted = new Set(
    chosen.filter(scope => !isOidcScope(scope)).map(scope => scope.slice(0, scope.indexOf(':')))
  );
  if (resources !== null && chosen.some(isOidcScope) && resources.includes(UTS_ACCOUNT_AUDIENCE)) {
    targeted.add(UTS_ACCOUNT_AUDIENCE);
  }
  if (
    resources !== null &&
    (resources.some(resource => !targeted.has(resource)) ||
      [...targeted].some(audience => !resources.includes(audience)))
  )
    return { outcome: 'invalid_target' };
  if (chosen.length === 0) {
    onInvalidScope?.('scope_empty');
    return { outcome: 'invalid_scope' };
  }
  if (chosen.length > UTS_MAX_TOKENS_PER_CALL) {
    onInvalidScope?.('scope_limit_exceeded');
    return { outcome: 'invalid_scope' };
  }
  if (new Set(chosen).size !== chosen.length) {
    onInvalidScope?.('scope_duplicate');
    return { outcome: 'invalid_scope' };
  }
  if (chosen.some(scope => !grantCoversScope(allowed, scope))) {
    onInvalidScope?.('scope_not_granted');
    return { outcome: 'invalid_scope' };
  }
  if (role !== undefined && !roleAllowsScopes(chosen, role)) {
    onInvalidScope?.('scope_role_denied');
    return { outcome: 'invalid_scope' };
  }
  return { outcome: 'ok', scopes: chosen, audiences };
}

export function roleAllowsScopes(scopes: readonly string[], role: UtsOrgRole | null): boolean {
  return scopes.every(scope => {
    const entry = utsScopeEntry(scope);
    return entry === null || roleAllowsScope(entry, role);
  });
}

/**
 * The replay-ledger expiry for a proof issued at `iat`, always extending past one clock-skew
 * window.
 */
export function dpopReplayExpirySql(iat: number): SQL {
  const lifetime = sql.raw(`interval '${DPOP_REPLAY_LIFETIME_SECONDS} seconds'`);
  return sql`greatest(to_timestamp(${iat}) + ${lifetime}, now() + ${lifetime})`;
}

function dpopProofBytes(jkt: Uint8Array): Buffer {
  return Buffer.from(jkt.buffer, jkt.byteOffset, jkt.byteLength);
}

/**
 * A guarded `uts.dpop_proofs` insert for CTE replay checks: `where` gates the insert on the
 * statement's liveness CTE and a conflict consumes nothing.
 */
export function insertDpopProofSql(
  jkt: Uint8Array,
  jti: string,
  expiresAt: SQL | string,
  where?: SQL
): SQL {
  const expiry = typeof expiresAt === 'string' ? sql`${expiresAt}::timestamptz` : expiresAt;
  return sql`insert into ${dpopProofs} (jkt, jti, expires_at)
    select
      ${dpopProofBytes(jkt)}::bytea,
      ${jti}::text,
      ${expiry}
    ${where === undefined ? sql`` : sql`where ${where}`}
    on conflict (jkt, jti) do nothing
    returning jti`;
}

async function consumeDpopProofRow(
  tx: UtsDb,
  values: { jkt: Uint8Array; jti: string; expiresAt: SQL | string }
): Promise<boolean> {
  const rows = await tx
    .insert(dpopProofs)
    .values({
      jkt: dpopProofBytes(values.jkt),
      jti: values.jti,
      expiresAt: values.expiresAt,
    })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return rows.length !== 0;
}

export async function consumeProof(tx: UtsDb, { jkt, jti, iat }: DpopProof): Promise<boolean> {
  return consumeDpopProofRow(tx, { jkt, jti, expiresAt: dpopReplayExpirySql(iat) });
}

/** Records `use` in the single-use ledger; false when its `jti` was recorded under `jkt` before. */
export async function consumeJtiUse(tx: UtsDb, { jkt, jti, expiresAt }: JtiUse): Promise<boolean> {
  return consumeDpopProofRow(tx, { jkt, jti, expiresAt: expiresAt.toISOString() });
}

export type StorePushedRequestInput = {
  requestHash: Uint8Array;
  clientId: string;
  params: string;
  expiresAt: Date;
  /** Optional RFC 9449 §10.1 DPoP proof `jti` consumed atomically with the pushed row. */
  dpopProof?: JtiUse;
};

export type StorePushedRequestResult = 'stored' | 'dpop_replayed' | 'collision';

export async function insertPushedAuthorizationRequest(
  tx: UtsDb,
  input: StorePushedRequestInput
): Promise<StorePushedRequestResult> {
  if (input.dpopProof !== undefined && !(await consumeJtiUse(tx, input.dpopProof))) {
    return 'dpop_replayed';
  }
  const hash = Buffer.from(
    input.requestHash.buffer,
    input.requestHash.byteOffset,
    input.requestHash.byteLength
  );
  // Explicit column list so PostgreSQL checks only the least-privilege column-level INSERT grant
  // (`request_hash, client_id, params, expires_at`), leaving `created_at` and `consumed_at` to defaults.
  const { rows } = await tx.execute<{ client_id: string }>(sql`
    INSERT INTO ${pushedAuthorizationRequests} (request_hash, client_id, params, expires_at)
    VALUES (${hash}, ${input.clientId}, ${input.params}, ${input.expiresAt.toISOString()})
    ON CONFLICT (request_hash) DO NOTHING
    RETURNING client_id
  `);
  return rows.length !== 0 ? 'stored' : 'collision';
}

export async function consumePushedAuthorizationRequest(
  tx: UtsDb,
  input: { requestHash: Uint8Array; clientId: string }
): Promise<string | null> {
  const hash = Buffer.from(
    input.requestHash.buffer,
    input.requestHash.byteOffset,
    input.requestHash.byteLength
  );
  const rows = await tx
    .update(pushedAuthorizationRequests)
    .set({ consumedAt: sql`now()` })
    .where(
      and(
        eq(pushedAuthorizationRequests.requestHash, hash),
        eq(pushedAuthorizationRequests.clientId, input.clientId),
        sql`${pushedAuthorizationRequests.consumedAt} IS NULL`,
        sql`${pushedAuthorizationRequests.expiresAt} > now()`
      )
    )
    .returning({ params: pushedAuthorizationRequests.params });
  return rows[0]?.params ?? null;
}

export async function readFirstPartyRefresh(
  tx: UtsDb,
  tokenHash: Uint8Array,
  lock: false | 'share' | 'update' = false,
  match?: { clientId: string; jkt: Uint8Array }
) {
  const query = tx
    .select({
      id: refreshGrants.id,
      accountId: refreshGrants.accountId,
      deviceSessionId: refreshGrants.deviceSessionId,
      clientId: refreshGrants.clientId,
      clientClass: refreshGrants.clientClass,
      parentId: refreshGrants.parentGrantId,
      idleExpiresAt: refreshGrants.idleExpiresAt,
      jkt: refreshGrants.dpopJkt,
      scopes: refreshGrants.allowedScopes,
      orgId: refreshGrants.orgId,
      selectedSsoConnection: refreshGrants.selectedSsoConnection,
      selectedSsoOrganization: refreshGrants.selectedSsoOrganization,
      selectedSsoActivation: refreshGrants.selectedSsoActivation,
      createdAt: refreshGrants.createdAt,
      expiresAt: refreshGrants.expiresAt,
      deadline: sql<string>`least(${refreshGrants.expiresAt}, ${refreshGrants.idleExpiresAt})::text`,
      revision: refreshGrants.widgetRevision,
      authTime: deviceSessions.authTime,
      amr: deviceSessions.amr,
      /** The SSO organization the interactive sign-in proved, for the `sso_org` claim. */
      ssoOrganizationId: deviceSessions.ssoOrganizationId,
      /**
       * The grant itself is live: its row and device session are active and unexpired. It says
       * nothing about the account, so a read can compare it with `accountActive` and `accountHeld`
       * from the same snapshot instead of treating a prepared hold's masked account as ended.
       */
      grantLive: sql<boolean>`(${refreshGrantLivenessSql({
        status: refreshGrants.status,
        deviceStatus: deviceSessions.status,
        expiresAt: refreshGrants.expiresAt,
        idleExpiresAt: refreshGrants.idleExpiresAt,
      })})`,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      /**
       * A prepared hold that began on an active account masks it as blocked while the removal is
       * in flight. The hold clears without the account being blocked, so a caller answers a
       * retryable 503 instead of the terminal refusal that would make a client delete its
       * credentials. A hold that began blocked stays terminal.
       */
      accountHeld: preparedHoldAccountMaskSql(accounts.status, accounts.id),
      due: sql<boolean>`${refreshGrants.lastUsedAt} < now() - interval '1 hour'`,
      at: sql<string>`now()::text`,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(
      match === undefined
        ? sql`${refreshGrants.tokenHash} = ${tokenHash}`
        : and(
            sql`${refreshGrants.tokenHash} = ${tokenHash}`,
            eq(refreshGrants.clientId, match.clientId),
            sql`${refreshGrants.dpopJkt} = ${match.jkt}`
          )
    );
  if (lock === false) {
    const [row] = await query;
    return row;
  }
  const [row] = await query.for(lock === 'share' ? 'share' : 'no key update', {
    of: refreshGrants,
  });
  return row;
}

export async function readThirdPartyRefresh(tx: UtsDb, tokenHash: Uint8Array, lock: boolean) {
  const query = tx
    .select({
      id: thirdPartyGrantFamilies.id,
      clientId: thirdPartyGrantFamilies.clientId,
      accountId: thirdPartyGrantFamilies.accountId,
      orgId: thirdPartyGrantFamilies.orgId,
      scopes: thirdPartyGrantFamilies.scopes,
      authTime: thirdPartyGrantFamilies.authTime,
      amr: thirdPartyGrantFamilies.amr,
      browserSessionId: thirdPartyGrantFamilies.selectedSsoBrowserSessionId,
      connection: thirdPartyGrantFamilies.selectedSsoConnection,
      organization: thirdPartyGrantFamilies.selectedSsoOrganization,
      /** The organization the approving browser proved through SSO; null for a legacy family. */
      ssoOrganizationId: thirdPartyGrantFamilies.ssoOrganizationId,
      serviceAccountId: thirdPartyGrantFamilies.serviceAccountId,
      authorizationDetails: thirdPartyGrantFamilies.authorizationDetails,
      issuedAt: thirdPartyRefreshTokens.issuedAt,
      /**
       * Seconds until a rotated token may rotate again: a family that already rotated waits 30
       * seconds between rotations, so a client cannot loop refreshes into unbounded rotated-token
       * and audit rows. Null when the token may rotate now (or has never rotated). The tombstone
       * read goes through the `family_expires_at` index, which a rotation copies from its family,
       * so it touches only this family's tombstones instead of scanning the table.
       */
      rotationRetryAfter: sql<
        number | null
      >`case when ${thirdPartyRefreshTokens.issuedAt} > now() - interval '30 seconds'
        and exists (select 1 from ${thirdPartyRotatedTokens}
          where ${thirdPartyRotatedTokens.familyExpiresAt} = ${thirdPartyGrantFamilies.expiresAt}
            and ${thirdPartyRotatedTokens.familyId} = ${thirdPartyGrantFamilies.id})
        then greatest(1, ceil(extract(epoch from ${thirdPartyRefreshTokens.issuedAt} + interval '30 seconds' - now())))::int end`,
      expiresAt: thirdPartyGrantFamilies.expiresAt,
      deadline: sql<string>`least(${thirdPartyGrantFamilies.expiresAt}, ${thirdPartyRefreshTokens.idleExpiresAt})::text`,
      live: sql<boolean>`(${thirdPartyRefreshTokens.idleExpiresAt} > now()
      AND ${thirdPartyGrantFamilies.status} = 'active'
      AND ${thirdPartyGrantFamilies.expiresAt} > now()
      AND ${thirdPartyConsents.status} = 'active'
      AND ${accounts.status} = 'active'
      AND ${thirdPartyClients.status} = 'active'
      AND ${allowsRefreshGrant})`,
      /** Family auth time in the millisecond precision the approving browser session compares. */
      authTimeMillis: sql<string>`date_trunc('milliseconds', ${thirdPartyGrantFamilies.authTime})::text`,
      /** The activation marker the consent pinned; the MCP pending-interactions refresh compares it. */
      consentActivation: thirdPartyConsents.selectedSsoActivation,
      /** Whether the joined consent still names this family's account, client, organization and scopes. */
      consentMatchesFamily: sql<boolean>`(${thirdPartyConsents.status} = 'active'
      AND ${thirdPartyConsents.accountId} = ${thirdPartyGrantFamilies.accountId}
      AND ${thirdPartyConsents.clientId} = ${thirdPartyGrantFamilies.clientId}
      AND ${thirdPartyConsents.orgId} IS NOT DISTINCT FROM ${thirdPartyGrantFamilies.orgId}
      AND ${thirdPartyConsents.scopes} = ${thirdPartyGrantFamilies.scopes})`,
    })
    .from(thirdPartyRefreshTokens)
    .innerJoin(
      thirdPartyGrantFamilies,
      eq(thirdPartyGrantFamilies.id, thirdPartyRefreshTokens.familyId)
    )
    .innerJoin(thirdPartyConsents, eq(thirdPartyConsents.id, thirdPartyGrantFamilies.consentId))
    .innerJoin(accounts, eq(accounts.id, thirdPartyGrantFamilies.accountId))
    .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, thirdPartyGrantFamilies.clientId))
    .where(sql`${thirdPartyRefreshTokens.tokenHash} = ${tokenHash}`);
  const [row] = await (lock
    ? query.for('update', { of: [thirdPartyRefreshTokens, thirdPartyGrantFamilies] })
    : query);
  return row;
}

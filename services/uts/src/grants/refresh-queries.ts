import {
  UTS_MAX_TOKENS_PER_CALL,
  type UtsOrgRole,
  isOidcScope,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Buffer } from 'node:buffer';
import { TRANSACTION_LOCK_TIMEOUT, type UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  dpopProofs,
  refreshGrants as refreshGrantsTable,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies as thirdPartyGrantFamiliesTable,
  thirdPartyRefreshTokens as thirdPartyRefreshTokensTable,
  thirdPartyRotatedTokens,
} from '../db/schema';
import type { JtiUse } from '../bff/client-auth';
import type { DpopProof } from '../oauth/dpop';
import { roleAllowsScope } from '../scopes/policy';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  assertAuthorityVersionFence,
  orgAuthorityIsMember,
  orgAuthorityRole,
} from '../subjects/selected-sso';
import { allowsRefreshGrant } from '../third-party/store';

/**
 * Design 5.3 first-party refresh lifetimes by client class: the idle window a renewal slides
 * by, and the absolute cap issuance stamps. The `refresh_grants_lifetime` check repeats these
 * pairs as an independent storage boundary; changing a pair here must move that check too.
 */
export const FIRST_PARTY_REFRESH_LIFETIMES = {
  desktop: { idleDays: 30, absoluteDays: 180 },
  mobile: { idleDays: 60, absoluteDays: 365 },
} as const;

/**
 * How long a first-party refresh or introspection waits for another transaction's row lock on
 * the grant: long enough for a normal concurrent refresh or revocation (tens of milliseconds) to
 * commit, short enough that a stalled transaction still fails closed with a retryable `55P03`.
 */
export const REFRESH_GRANT_LOCK_TIMEOUT_MS = 500;

const BOUNDED_GRANT_LOCK = sql.raw(`SET LOCAL lock_timeout = '${REFRESH_GRANT_LOCK_TIMEOUT_MS}ms'`);
const RESTORE_TRANSACTION_LOCK = sql.raw(`SET LOCAL lock_timeout = '${TRANSACTION_LOCK_TIMEOUT}'`);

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
  // Version fence: a subject operation newer than the prefetched answer refuses retryable.
  await assertAuthorityVersionFence(
    tx,
    accountId,
    authority === null || authority.kind === 'unavailable' ? undefined : authority.authorityVersion
  );
  const [account] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  return {
    active: account?.status === 'active' && orgAuthorityIsMember(authority),
    role: orgAuthorityRole(authority),
  };
}

export type ScopedRefresh = {
  scopes: readonly string[] | null;
  resources: readonly string[] | null;
};

export function selectTokenScopes(
  allowed: string[],
  { scopes, resources }: ScopedRefresh,
  role?: UtsOrgRole | null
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
  // An OIDC scope names the issuer's own identity claims, never an RFC 8707 resource: it rides
  // beside the resources the other scopes name.
  const targeted = chosen
    .filter(scope => !isOidcScope(scope))
    .map(scope => scope.slice(0, scope.indexOf(':')));
  if (
    resources !== null &&
    (targeted.some(audience => !resources.includes(audience)) ||
      resources.some(resource => !targeted.includes(resource)))
  )
    return { outcome: 'invalid_target' };
  if (
    chosen.length === 0 ||
    chosen.length > UTS_MAX_TOKENS_PER_CALL ||
    new Set(chosen).size !== chosen.length
  ) {
    return { outcome: 'invalid_scope' };
  }
  if (
    chosen.some(scope => !allowed.includes(scope)) ||
    (role !== undefined && !roleAllowsScopes(chosen, role))
  ) {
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

export async function consumeProof(tx: UtsDb, { jkt, jti, iat }: DpopProof): Promise<boolean> {
  const rows = await tx
    .insert(dpopProofs)
    .values({
      jkt: Buffer.from(jkt.buffer, jkt.byteOffset, jkt.byteLength),
      jti,
      expiresAt: sql`greatest(
        to_timestamp(${iat}) + interval '121 seconds',
        now() + interval '121 seconds'
      )`,
    })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return rows.length !== 0;
}

/** Records `use` in the single-use ledger; false when its `jti` was recorded under `jkt` before. */
export async function consumeJtiUse(tx: UtsDb, { jkt, jti, expiresAt }: JtiUse): Promise<boolean> {
  const rows = await tx
    .insert(dpopProofs)
    .values({
      jkt: Buffer.from(jkt.buffer, jkt.byteOffset, jkt.byteLength),
      jti,
      expiresAt: expiresAt.toISOString(),
    })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return rows.length !== 0;
}

export async function readFirstPartyRefresh(
  tx: UtsDb,
  tokenHash: Uint8Array,
  lock: false | 'update' | 'bounded_update' | 'bounded_share' = false,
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
      grantLive: sql<boolean>`(${and(
        eq(refreshGrants.status, 'active'),
        eq(deviceSessions.status, 'active'),
        gt(refreshGrants.expiresAt, sql`now()`),
        gt(refreshGrants.idleExpiresAt, sql`now()`)
      )})`,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      /**
       * A prepared hold that began on an active account masks it as blocked while the removal is
       * in flight. The hold clears without the account being blocked, so a caller answers a
       * retryable 503 instead of the terminal refusal that would make a client delete its
       * credentials. A hold that began blocked stays terminal.
       */
      accountHeld: sql<boolean>`(${accounts.status} = 'blocked' AND EXISTS (
        SELECT 1 FROM uts.authority_holds AS h
        WHERE h.subject = ${accounts.id}
          AND h.state = 'prepared'
          AND h.saved_status = 'active'
      ))`,
      due: sql<boolean>`${refreshGrants.lastUsedAt} < now() - interval '1 hour'`,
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
  if (lock === 'bounded_update' || lock === 'bounded_share') {
    // The bounded wait preserves the revocation-safety invariant: a concurrent refresh or
    // revocation commits in milliseconds, and the waiting read then reads the committed row under
    // READ COMMITTED (a revoked grant answers `invalid_grant`), never minting after revocation. A
    // transaction stalled past the bound aborts with `55P03`, which answers a retryable 503.
    await tx.execute(BOUNDED_GRANT_LOCK);
    const [row] = await (lock === 'bounded_share'
      ? query.for('share', { of: refreshGrants })
      : query.for('no key update', { of: refreshGrants }));
    // Restore the transaction's own lock timeout (`BEGIN_BOUNDED`) for later statements.
    await tx.execute(RESTORE_TRANSACTION_LOCK);
    return row;
  }
  const [row] = await (lock === false ? query : query.for('no key update', { of: refreshGrants }));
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

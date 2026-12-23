import type { UtsEnvironment, UtsTicketPurpose } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { byteaParameter } from '../bff/session-queries';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreTransactionOptions,
  type UtsDb,
  type WaitUntil,
} from '../db/client';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';
import { REFRESH_GRANT_LOCK_TIMEOUT_MS } from '../grants/refresh-queries';
import { DEFAULT_PERSONAL_DOMAIN_SSO_MODE } from '../grants/personal-domain-sso-mode';
import {
  noPersonalGrantSso,
  resolvePersonalGrantSso,
  type PersonalDomainSsoMode,
} from '../grants/personal-sso';
import type { DpopProof } from '../oauth/dpop';
import { ticketAuthorityTarget } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
} from '../sso-authority/ports';
import { issueGrantTicket, issueScopedGrantTicket } from './issue';
import { issuableRefreshGrant, scopedTicketTargetAllowed, ticketEligibility } from './predicates';
import { redeemTicket } from './redeem';

/** One-time tickets and their audit rows are committed in the same transaction. */

export type IssueTicketInput = {
  environment: UtsEnvironment;
  tokenHash: Uint8Array;
  grantId: string;
  clientId: string;
  proof: DpopProof;
  ticketHash: Uint8Array;
  purpose: UtsTicketPurpose;
  audience: string;
  resource: string | null;
};

export type IssueTicketResult =
  | { outcome: 'issued'; expiresAt: Date }
  | {
      outcome:
        | 'invalid_grant'
        | 'invalid_target'
        | 'dpop_mismatch'
        | 'dpop_replay'
        | 'temporarily_unavailable';
    };

/**
 * A ticket for an audience a ticket scope mapping names (migration `0050_grant_scope_tickets.sql`):
 * the grant must hold `scope`, and `orgId` (null: personal, or the grant's own organization) must
 * meet the membership, SSO and role rule.
 */
export type IssueScopeTicketInput = IssueTicketInput & { scope: string; orgId: string | null };
export type IssueScopeTicketResult = IssueTicketResult | { outcome: 'org_denied' };

export type RedeemedTicket = {
  accountId: string;
  purpose: UtsTicketPurpose;
  resource: string | null;
  orgId: string | null;
  grantId: string;
  clientId: string;
  sourceExpiresAt?: number;
};

export type RedeemTicketResult =
  | ({ outcome: 'redeemed' } & RedeemedTicket)
  | { outcome: 'unknown' };

export type TicketStore = {
  issue(input: IssueTicketInput): Promise<IssueTicketResult>;
  issueForScope(input: IssueScopeTicketInput): Promise<IssueScopeTicketResult>;
  redeem(
    environment: UtsEnvironment,
    ticketHash: Uint8Array,
    audience: string,
    purpose: UtsTicketPurpose,
    resource: string | null
  ): Promise<RedeemTicketResult>;
};

export type TicketAccess = <Result>(
  work: (store: TicketStore) => Promise<Result>
) => Promise<Result>;

export function ticketAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  mode?: PersonalDomainSsoMode
): TicketAccess {
  return work => {
    const session = createIdentityStoreSession(connectionString, context);
    const store = {
      drizzle: <Result>(run: (db: UtsDb) => PromiseLike<Result>) =>
        session.access(inner => inner.drizzle(run)),
      transaction: <Result>(
        run: (tx: UtsDb) => PromiseLike<Result>,
        options?: IdentityStoreTransactionOptions
      ) => session.access(inner => inner.transaction(run, options)),
    } as unknown as IdentityStore;
    return session.scope(() =>
      work(identityStoreTickets(store, ports, mode, () => session.release()))
    );
  };
}

/**
 * The grant a ticket request presents, by the refresh token's hash and the grant id it names, and
 * whether the request's DPoP key is the grant's. Only a caller holding both the token and its key
 * makes UTS ask Web for SSO or organization authority: a forged or stolen token alone never
 * reaches Web. A wrong key still runs the transaction, which records the mismatch.
 */
async function presentedGrant(db: UtsDb, input: IssueTicketInput) {
  const [row] = await db
    .select({
      accountId: refreshGrants.accountId,
      orgId: refreshGrants.orgId,
      keyMatches: sql<boolean>`${refreshGrants.dpopJkt} = ${byteaParameter(input.proof.jkt)}`,
      ssoConnectionId: refreshGrants.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
    })
    .from(refreshGrants)
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .innerJoin(deviceSessions, eq(refreshGrants.deviceSessionId, deviceSessions.id))
    .where(
      and(
        eq(refreshGrants.tokenHash, byteaParameter(input.tokenHash)),
        eq(refreshGrants.id, input.grantId),
        eq(refreshGrants.clientId, input.clientId),
        issuableRefreshGrant
      )
    );
  return row ?? null;
}

/**
 * Every ticket statement over one identity-store connection. Issuance reads authority before
 * the transaction opens, and only for a request that proved its grant.
 * A request that names no stored grant or ticket answers without opening a transaction.
 */
export function identityStoreTickets(
  store: IdentityStore,
  ports: AuthorityPorts,
  mode: PersonalDomainSsoMode = DEFAULT_PERSONAL_DOMAIN_SSO_MODE,
  release?: () => void
): TicketStore {
  async function issueAuthority(input: IssueTicketInput, requestedOrgId: string | null) {
    const presented = await store.drizzle(db => presentedGrant(db, input));
    if (presented === null) return null;
    if (!presented.keyMatches) return { authority: null, personal: noPersonalGrantSso };
    const authorityOrgId = presented.orgId ?? requestedOrgId;
    const personalLookup =
      presented.orgId === null &&
      (presented.ssoConnectionId !== null || presented.primaryEmail !== null);
    if (authorityOrgId !== null || personalLookup) release?.();
    const [authority, personal] = await Promise.all([
      resolveOrgAuthorityOrNull(ports, presented.accountId, authorityOrgId),
      presented.orgId === null
        ? resolvePersonalGrantSso(ports, presented, mode)
        : noPersonalGrantSso,
    ]);
    return { authority, personal };
  }

  return {
    async issue(input) {
      const prefetched = await issueAuthority(input, null);
      if (prefetched === null) return { outcome: 'invalid_grant' };
      return store.transaction(
        tx => issueGrantTicket(tx, input, prefetched.authority, prefetched.personal),
        { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS }
      );
    },
    async issueForScope(input) {
      if (!scopedTicketTargetAllowed(input)) {
        return { outcome: 'invalid_target' };
      }
      const prefetched = await issueAuthority(input, input.orgId);
      if (prefetched === null) return { outcome: 'invalid_grant' };
      return store.transaction(
        tx => issueScopedGrantTicket(tx, input, prefetched.authority, prefetched.personal),
        { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS }
      );
    },

    async redeem(environment, ticketHash, audience, purpose, resource) {
      const target = await store.drizzle(db => ticketAuthorityTarget(db, ticketHash));
      if (target === null) return { outcome: 'unknown' };
      const eligibility = ticketEligibility(target, { audience, purpose, resource });
      if (eligibility.outcome === 'expired') return { outcome: 'unknown' };
      const needsAuthority = eligibility.outcome === 'eligible';
      let authority: Awaited<ReturnType<typeof resolveOrgAuthorityOrNull>> = null;
      let sessionSso: Awaited<ReturnType<typeof ssoAuthorityForConnection>> | null = null;
      if (needsAuthority) {
        if (target.orgId !== null || target.connection !== null) release?.();
        [authority, sessionSso] = await Promise.all([
          resolveOrgAuthorityOrNull(ports, target.accountId, target.orgId),
          target.connection === null
            ? Promise.resolve(null)
            : ssoAuthorityForConnection(ports.sso, target.connection),
        ]);
      }
      return store.transaction(tx =>
        redeemTicket(
          tx,
          environment,
          byteaParameter(ticketHash),
          audience,
          purpose,
          resource,
          authority,
          sessionSso
        )
      );
    },
  };
}

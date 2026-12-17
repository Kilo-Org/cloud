import type { UtsEnvironment, UtsTicketPurpose } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { byteaParameter } from '../bff/session-queries';
import { type IdentityStore, type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, refreshGrants } from '../db/schema';
import {
  noPersonalGrantSso,
  resolvePersonalGrantSso,
  type PersonalDomainSsoMode,
} from '../grants/personal-sso';
import type { DpopProof } from '../oauth/dpop';
import { ticketBinding, ticketSessionConnection } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
} from '../sso-authority/ports';
import { issueGrantTicket, issueScopedGrantTicket } from './issue';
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
  | { outcome: 'invalid_grant' | 'invalid_target' | 'dpop_mismatch' | 'dpop_replay' };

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
  return work =>
    withIdentityStore(connectionString, context, store =>
      work(identityStoreTickets(store, ports, mode))
    );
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
    .where(
      and(
        eq(refreshGrants.tokenHash, byteaParameter(input.tokenHash)),
        eq(refreshGrants.id, input.grantId)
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
  mode: PersonalDomainSsoMode = 'observe'
): TicketStore {
  async function issueAuthority(input: IssueTicketInput, requestedOrgId: string | null) {
    const presented = await store.drizzle(db => presentedGrant(db, input));
    if (presented === null) return null;
    if (!presented.keyMatches) return { authority: null, personal: noPersonalGrantSso };
    const [authority, personal] = await Promise.all([
      resolveOrgAuthorityOrNull(ports, presented.accountId, presented.orgId ?? requestedOrgId),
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
      return store.transaction(tx =>
        issueGrantTicket(tx, input, prefetched.authority, prefetched.personal)
      );
    },
    async issueForScope(input) {
      const prefetched = await issueAuthority(input, input.orgId);
      if (prefetched === null) return { outcome: 'invalid_grant' };
      return store.transaction(tx =>
        issueScopedGrantTicket(tx, input, prefetched.authority, prefetched.personal)
      );
    },

    async redeem(environment, ticketHash, audience, purpose, resource) {
      const binding = await store.drizzle(db => ticketBinding(db, ticketHash));
      if (binding === null) return { outcome: 'unknown' };
      const authority = await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
      const target = await store.drizzle(db => ticketSessionConnection(db, ticketHash));
      const sessionSso =
        target === null
          ? undefined
          : target.connection === null
            ? null
            : await ssoAuthorityForConnection(ports.sso, target.connection);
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

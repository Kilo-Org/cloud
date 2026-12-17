import type { UtsEnvironment, UtsTicketPurpose } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { byteaParameter } from '../bff/session-queries';
import { type IdentityStore, type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, browserSessions, deviceSessions, refreshGrants, tickets } from '../db/schema';
import {
  noPersonalGrantSso,
  resolvePersonalGrantSso,
  type PersonalDomainSsoMode,
} from '../grants/personal-sso';
import type { DpopProof } from '../oauth/dpop';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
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

const grantSelection = {
  accountId: refreshGrants.accountId,
  orgId: refreshGrants.orgId,
  ssoConnectionId: refreshGrants.selectedSsoConnection,
  primaryEmail: accounts.primaryEmail,
};

const grantDeviceSessionJoin = eq(deviceSessions.id, refreshGrants.deviceSessionId);
const grantAccountJoin = eq(accounts.id, refreshGrants.accountId);
const grantLiveness = and(
  eq(refreshGrants.status, 'active'),
  eq(deviceSessions.status, 'active'),
  gt(refreshGrants.expiresAt, sql`now()`),
  gt(refreshGrants.idleExpiresAt, sql`now()`),
  isNull(refreshGrants.parentGrantId)
);

/**
 * The grant a ticket request presents, by the refresh token's hash and the grant id it names, and
 * whether the request's DPoP key is the grant's. Only a caller holding both the token and its key
 * makes UTS ask Web for SSO or organization authority: a forged or stolen token alone never
 * reaches Web. A wrong key still runs the transaction, which records the mismatch.
 */
async function presentedGrant(db: UtsDb, input: IssueTicketInput) {
  const [row] = await db
    .select({
      ...grantSelection,
      keyMatches: sql<boolean>`${refreshGrants.dpopJkt} = ${byteaParameter(input.proof.jkt)}`,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, grantDeviceSessionJoin)
    .innerJoin(accounts, grantAccountJoin)
    .where(
      sql`${refreshGrants.tokenHash} = ${byteaParameter(input.tokenHash)}
        and ${refreshGrants.id} = ${input.grantId}
        and ${refreshGrants.clientId} = ${input.clientId}
        and ${grantLiveness}`
    );
  return row ?? null;
}

const ticketSelection = {
  accountId: tickets.accountId,
  orgId: tickets.orgId,
  status: tickets.status,
  unexpired: sql<boolean>`${tickets.expiresAt} > now()`,
  alreadyReuseAudited: sql<boolean>`coalesce(${tickets.deniedAuditedAt} >= ${tickets.consumedAt}, false)`,
  audience: tickets.audience,
  purpose: tickets.purpose,
  resource: tickets.resource,
  connection: sql<
    string | null
  >`coalesce(${browserSessions.ssoConnectionId}, ${refreshGrants.selectedSsoConnection})`,
};

const ticketBrowserSessionJoin = eq(browserSessions.id, tickets.webSessionId);
const ticketGrantJoin = eq(refreshGrants.id, tickets.grantId);

/**
 * The one ticket read redemption performs before opening its transaction: the immutable target
 * binding, settled status, expiry and reuse-audit state, and the coalesced source SSO connection.
 */
async function presentedTicket(db: UtsDb, ticketHash: Uint8Array) {
  const [row] = await db
    .select(ticketSelection)
    .from(tickets)
    .leftJoin(browserSessions, ticketBrowserSessionJoin)
    .leftJoin(refreshGrants, ticketGrantJoin)
    .where(eq(tickets.ticketHash, byteaParameter(ticketHash)));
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
      const presented = await store.drizzle(db => presentedTicket(db, ticketHash));
      if (presented === null) return { outcome: 'unknown' };
      if (presented.status === 'consumed') {
        if (presented.alreadyReuseAudited) return { outcome: 'unknown' };
      } else if (!presented.unexpired) {
        return { outcome: 'unknown' };
      }
      const candidate =
        presented.status === 'issued' &&
        presented.unexpired &&
        presented.audience === audience &&
        presented.purpose === purpose &&
        presented.resource === resource;
      let authority: OrgAuthorityAnswer | null = null;
      let sessionSso: OrgAuthority | null | undefined = undefined;
      if (candidate) {
        [authority, sessionSso] = await Promise.all([
          resolveOrgAuthorityOrNull(ports, presented.accountId, presented.orgId),
          presented.connection === null
            ? Promise.resolve(null)
            : ssoAuthorityForConnection(ports.sso, presented.connection),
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

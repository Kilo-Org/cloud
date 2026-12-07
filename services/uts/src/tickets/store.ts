import type { UtsEnvironment, UtsTicketPurpose } from '@kilocode/uts-contracts';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
import type { ProofBinding } from '../grants/store';
import { byteaParameter } from '../bff/session-queries';
import { issueGrantTicket, issueScopedGrantTicket } from './issue';
import { redeemTicket } from './redeem';

/** One-time tickets and their audit rows are committed in the same transaction. */

export type IssueTicketInput = {
  environment: UtsEnvironment;
  tokenHash: Uint8Array;
  grantId: string;
  clientId: string;
  proof: ProofBinding;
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

export function ticketAccess(connectionString: string, context: WaitUntil): TicketAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreTickets(store)));
}

export function identityStoreTickets(store: IdentityStore): TicketStore {
  return {
    issue: input => store.transaction(tx => issueGrantTicket(tx, input)),
    issueForScope: input => store.transaction(tx => issueScopedGrantTicket(tx, input)),

    async redeem(environment, ticketHash, audience, purpose, resource) {
      return store.transaction(tx =>
        redeemTicket(tx, environment, byteaParameter(ticketHash), audience, purpose, resource)
      );
    },
  };
}

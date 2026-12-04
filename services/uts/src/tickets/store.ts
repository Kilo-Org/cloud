import type { UtsEnvironment, UtsTicketPurpose } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
import type { ProofBinding } from '../grants/store';
import { byteaParameter } from '../bff/session-queries';
import { redeemTicket } from './redeem';

/**
 * The one-time ticket statements (migration `0008_passkeys_device_tickets.sql`, design 5.3): a
 * ticket is minted from a first-party grant in one statement with its audit row, and consumed by
 * its first redemption in one statement with its audit row.
 */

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

const IssueRowSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('issued'), ticket_expires_at: z.date() }),
  z.object({
    outcome: z.enum(['invalid_grant', 'invalid_target', 'dpop_mismatch', 'dpop_replay']),
  }),
]);

const IssueScopeRowSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('issued'), ticket_expires_at: z.date() }),
  z.object({
    outcome: z.enum([
      'invalid_grant',
      'invalid_target',
      'dpop_mismatch',
      'dpop_replay',
      'org_denied',
    ]),
  }),
]);


export function identityStoreTickets(store: IdentityStore): TicketStore {
  async function one<Row extends z.ZodType>(
    text: string,
    values: readonly unknown[],
    row: Row
  ): Promise<z.output<Row>> {
    const result = await store.maybeOne({ text, values }, row);
    if (result === null) throw new Error('a ticket function returned no row');
    return result;
  }

  return {
    async issue(input) {
      const row = await one(
        'SELECT * FROM uts.issue_ticket($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [
          input.environment,
          input.tokenHash,
          input.grantId,
          input.clientId,
          input.proof.jkt,
          input.proof.jti,
          input.ticketHash,
          input.purpose,
          input.audience,
          input.resource,
        ],
        IssueRowSchema
      );
      if (row.outcome !== 'issued') return { outcome: row.outcome };
      return { outcome: 'issued', expiresAt: row.ticket_expires_at };
    },

    async issueForScope(input) {
      const row = await one(
        'SELECT * FROM uts.issue_grant_scope_ticket($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
        [
          input.environment,
          input.tokenHash,
          input.grantId,
          input.clientId,
          input.proof.jkt,
          input.proof.jti,
          input.ticketHash,
          input.purpose,
          input.audience,
          input.resource,
          input.scope,
          input.orgId,
        ],
        IssueScopeRowSchema
      );
      if (row.outcome !== 'issued') return { outcome: row.outcome };
      return { outcome: 'issued', expiresAt: row.ticket_expires_at };
    },

    async redeem(environment, ticketHash, audience, purpose, resource) {
      return store.transaction(tx =>
        redeemTicket(tx, environment, byteaParameter(ticketHash), audience, purpose, resource)
      );
    },
  };
}

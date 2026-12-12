import {
  TicketRedeemResultSchema,
  raceRpcCall,
  type UtsTicketPurpose,
} from '@kilocode/uts-contracts';

export { TicketRedeemResultSchema, cloudAgentEntryTicketResource } from '@kilocode/uts-contracts';
export type { TicketRedeemResult } from '@kilocode/uts-contracts';

/**
 * The UTS `TicketRedeemer` entrypoint as a service binding. Its `props.caller` is the binding
 * Worker's deployed name, which UTS authorizes for its own audiences only.
 */
export type UtsTicketRedeemerBinding = {
  redeem(
    ticket: string,
    audience: string,
    purpose: string,
    resource: string | null,
    includeSourceExpiry?: boolean
  ): Promise<unknown>;
};

/**
 * `redeemed`: UTS consumed the ticket in the same statement that checked it, for exactly this
 * audience, purpose and resource, while its source grant or browser session was live. `invalid`:
 * a rejected ticket or a permanent store failure. `unavailable`: the redemption could not run
 * or its outcome is unknown. A binding refusal is identified for callers that cannot retry it.
 */
export type UtsTicketRedemption =
  | {
      kind: 'redeemed';
      accountId: string;
      organizationId: string | null;
      /** The source grant/session (`sid`) the ticket was minted from, for socket liveness. */
      sid: string;
      sourceExpiresAt?: number;
    }
  | { kind: 'invalid' }
  | { kind: 'unavailable'; reason?: 'refused' };

/** A UTS ticket is 32 random bytes as base64url; a legacy entry ticket is a JWT. */
export function isUtsTicket(ticket: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(ticket);
}

/** How long a ticket redemption waits for UTS before answering `unavailable`. */
export const UTS_TICKET_REDEEM_TIMEOUT_MS = 5_000;

/**
 * Redeems `ticket` for exactly `expected`, with the source expiry when UTS provides it.
 * The RPC deadline bounds a hung binding, and even late answers are disposed.
 */
export async function redeemUtsTicket(
  binding: UtsTicketRedeemerBinding,
  ticket: string,
  expected: {
    audience: string;
    purpose: UtsTicketPurpose;
    resource: string;
  }
): Promise<UtsTicketRedemption> {
  const timed = await raceRpcCall(
    () => binding.redeem(ticket, expected.audience, expected.purpose, expected.resource, true),
    TicketRedeemResultSchema,
    UTS_TICKET_REDEEM_TIMEOUT_MS
  );
  if (timed.status !== 'ok') return { kind: 'unavailable' };
  const answer = timed.data;
  if (answer.status === 'invalid_ticket' || answer.status === 'failed') return { kind: 'invalid' };
  if (answer.status === 'refused') return { kind: 'unavailable', reason: 'refused' };
  if (answer.status === 'unavailable') return { kind: 'unavailable' };
  const redemption = answer.redemption;
  if (
    redemption.audience !== expected.audience ||
    redemption.purpose !== expected.purpose ||
    redemption.resource !== expected.resource
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'redeemed',
    accountId: redemption.sub,
    organizationId: redemption.org ?? null,
    sid: redemption.sid,
    ...(redemption.sourceExpiresAt === undefined
      ? {}
      : { sourceExpiresAt: redemption.sourceExpiresAt }),
  };
}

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
    includeSourceExpiry?: boolean,
    /**
     * STS token authorizing the binding caller for `uts:tickets.redeem`. UTS enforces STS
     * admission with `expectedCaller` set to this binding Worker's name, so production calls
     * require a token minted for this caller's workload and scope. Only deployments without STS
     * may omit it; a missing or caller-mismatched token is refused on the UTS side.
     */
    auth?: unknown
  ): Promise<unknown>;
};

/**
 * `redeemed`: UTS consumed the ticket in the same statement that checked it, for exactly this
 * audience, purpose and resource, while its source grant or browser session was live. `invalid`:
 * a rejected ticket. `unavailable`: a redemption failure or unknown outcome, with `retryable`
 * false for an explicit binding refusal or permanent store failure.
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
  | { kind: 'unavailable'; retryable: boolean };

/** A UTS ticket is 32 random bytes as base64url; a legacy entry ticket is a JWT. */
export function isUtsTicket(ticket: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(ticket);
}

/** How long a ticket redemption waits for UTS before answering `unavailable`. */
export const UTS_TICKET_REDEEM_TIMEOUT_MS = 5_000;

/**
 * Redeems `ticket` for exactly `expected`, with the source expiry when UTS provides it.
 * Pass a caller-matched STS token as `auth` in deployments that enforce STS admission; an
 * omitted or caller-mismatched token is refused by UTS and surfaces as
 * `{ kind: 'unavailable', retryable: false }`, so unauthenticated redemption fails
 * non-retryably. Omit `auth` only for deployments without STS (local development binding-only
 * calls). The RPC deadline bounds a hung binding, and even late answers are disposed.
 */
export async function redeemUtsTicket(
  binding: UtsTicketRedeemerBinding,
  ticket: string,
  expected: {
    audience: string;
    purpose: UtsTicketPurpose;
    resource: string;
  },
  /**
   * STS token minted for this binding Worker's caller identity and the `uts:tickets.redeem`
   * scope. Required when the backing UTS service enforces STS admission; a missing, malformed,
   * or wrong-caller token is refused and mapped to `{ kind: 'unavailable', retryable: false }`.
   */
  auth?: string
): Promise<UtsTicketRedemption> {
  const timed = await raceRpcCall(
    () =>
      auth === undefined
        ? binding.redeem(ticket, expected.audience, expected.purpose, expected.resource, true)
        : binding.redeem(
            ticket,
            expected.audience,
            expected.purpose,
            expected.resource,
            true,
            auth
          ),
    TicketRedeemResultSchema,
    UTS_TICKET_REDEEM_TIMEOUT_MS
  );
  if (timed.status !== 'ok') return { kind: 'unavailable', retryable: true };
  const answer = timed.data;
  if (answer.status === 'invalid_ticket') return { kind: 'invalid' };
  if (answer.status === 'unavailable') return { kind: 'unavailable', retryable: true };
  if (answer.status === 'refused' || answer.status === 'failed') {
    return { kind: 'unavailable', retryable: false };
  }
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

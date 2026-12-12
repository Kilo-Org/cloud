import {
  TicketRedeemResultSchema,
  rpcCall,
  type TicketRedeemResult,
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
 * any ticket it cannot redeem (unknown, used, expired, revoked, or minted for another target).
 * `unavailable`: a failure a retry may fix, or a misconfigured binding.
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
  | { kind: 'unavailable' };

/** A UTS ticket is 32 random bytes as base64url; a legacy entry ticket is a JWT. */
export function isUtsTicket(ticket: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(ticket);
}

/** How long a ticket redemption waits for UTS before answering `unavailable`. */
export const UTS_TICKET_REDEEM_TIMEOUT_MS = 5_000;


/**
 * Redeems `ticket` for exactly `expected`, through `rpcCall` bounded by
 * `UTS_TICKET_REDEEM_TIMEOUT_MS`, so every answer — success, refusal, malformed, or one that
 * lands after the timeout — is disposed exactly once and a hung binding answers `unavailable`
 * instead of holding the request open. `includeSourceExpiry` defaults to `true` (the
 * cloud-agent-next caller reads the source grant's expiry); a caller that passes `false` makes
 * the exact four-argument wire call, so an older redeemer never sees the fifth argument.
 */
export async function redeemUtsTicket(
  binding: UtsTicketRedeemerBinding,
  ticket: string,
  expected: {
    audience: string;
    purpose: UtsTicketPurpose;
    resource: string;
    includeSourceExpiry?: boolean;
  }
): Promise<UtsTicketRedemption> {
  const controller = new AbortController();
  const handle = setTimeout(() => controller.abort(), UTS_TICKET_REDEEM_TIMEOUT_MS);
  let answer: TicketRedeemResult;
  try {
    answer = await rpcCall(
      () =>
        expected.includeSourceExpiry === false
          ? binding.redeem(ticket, expected.audience, expected.purpose, expected.resource)
          : binding.redeem(
              ticket,
              expected.audience,
              expected.purpose,
              expected.resource,
              true
            ),
      TicketRedeemResultSchema,
      controller.signal
    );
  } catch {
    // A failed call, a malformed answer, and a timeout (whose late result `rpcCall` only
    // disposes) all leave the ticket's fate unknown to this caller: a retry may fix it.
    return { kind: 'unavailable' };
  } finally {
    clearTimeout(handle);
  }
  if (answer.status === 'invalid_ticket') return { kind: 'invalid' };
  if (answer.status !== 'redeemed') return { kind: 'unavailable' };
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

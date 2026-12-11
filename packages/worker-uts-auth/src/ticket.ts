import { TicketRedemptionSchema, type UtsTicketPurpose } from '@kilocode/uts-contracts';

export { cloudAgentEntryTicketResource } from '@kilocode/uts-contracts';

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

export async function redeemUtsTicket(
  binding: UtsTicketRedeemerBinding,
  ticket: string,
  expected: { audience: string; purpose: UtsTicketPurpose; resource: string }
): Promise<UtsTicketRedemption> {
  let answer: unknown;
  try {
    // Old callers do not opt in, so old strict readers never see the new field.
    answer = await binding.redeem(
      ticket,
      expected.audience,
      expected.purpose,
      expected.resource,
      true
    );
  } catch {
    return { kind: 'unavailable' };
  }
  if (typeof answer !== 'object' || answer === null || !('status' in answer)) {
    return { kind: 'unavailable' };
  }
  if (answer.status === 'invalid_ticket') return { kind: 'invalid' };
  if (answer.status !== 'redeemed' || !('redemption' in answer)) return { kind: 'unavailable' };
  const redemption = TicketRedemptionSchema.safeParse(answer.redemption);
  if (
    !redemption.success ||
    redemption.data.audience !== expected.audience ||
    redemption.data.purpose !== expected.purpose ||
    redemption.data.resource !== expected.resource
  ) {
    return { kind: 'unavailable' };
  }
  return {
    kind: 'redeemed',
    accountId: redemption.data.sub,
    organizationId: redemption.data.org ?? null,
    sid: redemption.data.sid,
    ...(redemption.data.sourceExpiresAt === undefined
      ? {}
      : { sourceExpiresAt: redemption.data.sourceExpiresAt }),
  };
}

import { z } from 'zod';

import type { Env } from '../env';

/**
 * UTS one-use live tickets (design 5.3, contract C3). A client mints a 60-second single-use ticket
 * from its own UTS grant (`POST /tickets`) with the audience `session-sync-live`, purpose `stream`
 * and the exact resource marker of the socket it opens. This Worker redeems it through the UTS
 * `TicketRedeemer` entrypoint, so the ticket is consumed by its first use and a second use, another
 * resource or another audience redeems nothing.
 *
 * The audience is its own (`session-sync-live:connect` is the only scope that names it), so the
 * UTS issue statement admits a ticket only from a grant that holds that live-socket scope: a grant
 * for another purpose can mint nothing here. The resource marker keeps the three socket kinds
 * apart even though they share one purpose.
 */

/** The UTS audience and scope family of live socket tickets. */
export const UTS_LIVE_AUDIENCE = 'session-sync-live';

/** One purpose serves the three sockets; the resource marker distinguishes them. */
export const UTS_LIVE_PURPOSE = 'stream';

/** A presence socket's resource marker. */
export const PRESENCE_TICKET_RESOURCE = 'presence';

/** A notifications socket's resource marker. */
export const NOTIFICATIONS_TICKET_RESOURCE = 'notifications';

/** The exact resource marker of a relay socket: its session id. */
export function relayTicketResource(sessionID: string): string {
  return sessionID;
}

/** A UTS ticket is 32 random bytes in unpadded base64url, never a signed JWT. */
export function isOpaqueUtsTicket(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

/**
 * The named entrypoint of the UTS Worker that consumes a ticket. Only a deploy in the account can
 * set the binding's `props.caller`, and UTS lists the caller's audiences, so this Worker can
 * redeem only its own live-socket tickets.
 */
export type UtsTicketRedeemer = {
  redeem(
    ticket: unknown,
    audience: unknown,
    purpose: unknown,
    resource: unknown
  ): Promise<{ status: string; redemption?: unknown }>;
};

import { z } from 'zod';

const redemptionSchema = z.strictObject({
  sub: z.string().min(1).max(255),
  sid: z.uuid(),
  client_id: z.string().min(1),
  purpose: z.string().min(1),
  audience: z.string().min(1),
  resource: z.string().min(1).optional(),
  org: z.uuid().optional(),
});

export type UtsTicketRedemption = z.infer<typeof redemptionSchema>;

/**
 * `ok` carries the redeemed account and its device/grant (`sid`). A refusal is not retryable; an
 * unavailable store is, and the caller answers 503 rather than a false 401.
 */
export type UtsTicketCheck =
  | { ok: true; redemption: UtsTicketRedemption }
  | { ok: false; retryable: boolean };

/**
 * Redeems `ticket` for exactly `resource`, the resource marker the caller is about to open. A
 * deployment without the binding refuses every ticket: the legacy path is unchanged and no ticket
 * is ever accepted without a redemption.
 */
export async function redeemUtsTicket(
  env: Pick<Env, 'UTS_TICKETS'>,
  ticket: string,
  resource: string
): Promise<UtsTicketCheck> {
  const binding = env.UTS_TICKETS;
  if (binding === undefined) return { ok: false, retryable: false };
  let result: { status: string; redemption?: unknown };
  try {
    result = await binding.redeem(ticket, UTS_LIVE_AUDIENCE, UTS_LIVE_PURPOSE, resource);
  } catch {
    return { ok: false, retryable: true };
  }
  if (result === null || typeof result !== 'object') return { ok: false, retryable: false };
  if (result.status === 'unavailable') return { ok: false, retryable: true };
  if (result.status !== 'redeemed') return { ok: false, retryable: false };
  const parsed = redemptionSchema.safeParse(result.redemption);
  if (
    !parsed.success ||
    parsed.data.audience !== UTS_LIVE_AUDIENCE ||
    parsed.data.purpose !== UTS_LIVE_PURPOSE ||
    parsed.data.resource !== resource
  ) {
    return { ok: false, retryable: false };
  }
  return { ok: true, redemption: parsed.data };
}

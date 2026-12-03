import {
  cloudAgentEntryTicketResource,
  isUtsTicket,
  redeemUtsTicket,
} from '@kilocode/worker-uts-auth/ticket';
import { STREAM_TICKET_AUDIENCE, TERMINAL_TICKET_AUDIENCE } from './auth.js';
import type { Env } from './types.js';

type EntryTarget =
  | { purpose: 'stream'; cloudAgentSessionId: string }
  | { purpose: 'terminal'; cloudAgentSessionId: string; ptyId: string };

/**
 * Whether this entry request carries a UTS one-use ticket this deployment redeems. Unset
 * `UTS_ENTRY_TICKET_ACCEPT` keeps every ticket on the legacy path, which refuses a UTS ticket as
 * an invalid signature.
 */
export function selectsUtsEntryTicket(env: Env, ticket: string): boolean {
  return env.UTS_ENTRY_TICKET_ACCEPT === 'true' && isUtsTicket(ticket);
}

/**
 * Redeems a selected UTS entry ticket for exactly `target`. UTS consumes it atomically and checks
 * that its browser session or grant, the account and any organization rule are live. The caller
 * still checks that the account may open the session now.
 */
export async function redeemUtsEntryTicket(
  env: Env,
  ticket: string,
  target: EntryTarget
): Promise<{ userId: string; organizationId: string | null } | Response> {
  if (!env.UTS_TICKET_REDEEMER) {
    return new Response('Ticket redemption is unavailable', { status: 503 });
  }
  const result = await redeemUtsTicket(env.UTS_TICKET_REDEEMER, ticket, {
    audience: target.purpose === 'stream' ? STREAM_TICKET_AUDIENCE : TERMINAL_TICKET_AUDIENCE,
    purpose: target.purpose,
    resource: cloudAgentEntryTicketResource(target),
  });
  if (result.kind === 'invalid') return new Response('Invalid ticket', { status: 401 });
  if (result.kind === 'unavailable') {
    return new Response('Ticket redemption is unavailable', {
      status: 503,
      headers: { 'Retry-After': '2' },
    });
  }
  return { userId: result.accountId, organizationId: result.organizationId };
}

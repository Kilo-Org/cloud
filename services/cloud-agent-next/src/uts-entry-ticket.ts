import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { STS_UTS_TICKETS_REDEEM } from '@kilocode/sts-contracts/service-names';
import { UTS_TICKET_SCOPE_MAPPING } from '@kilocode/uts-contracts';
import { runWithFeedAuthWaitUntil, stsFeedAuthFromEnv } from '@kilocode/worker-uts-auth';
import {
  cloudAgentEntryTicketResource,
  redeemUtsTicket,
  UTS_TICKET_REDEEM_TIMEOUT_MS,
} from '@kilocode/worker-uts-auth/ticket';
import { STREAM_TICKET_AUDIENCE } from './auth.js';
import type { Env } from './types.js';

const TERMINAL_TICKET_AUDIENCE = UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:terminal'].audience;

type EntryTarget =
  | { purpose: 'stream'; cloudAgentSessionId: string }
  | { purpose: 'terminal'; cloudAgentSessionId: string; ptyId: string };

/**
 * Redeems a selected UTS entry ticket for exactly `target`. UTS consumes it atomically and checks
 * that its browser session or grant, the account and any organization rule are live. The caller
 * still checks that the account may open the session now.
 */
export async function redeemUtsEntryTicket(
  env: Env,
  ticket: string,
  target: EntryTarget,
  ctx?: ServiceTokensExecutionContext
): Promise<
  | {
      userId: string;
      organizationId: string | null;
      sid: string;
      redeemedAt: number;
      sourceExpiresAt?: number;
    }
  | Response
> {
  if (!env.UTS_TICKET_REDEEMER) {
    return new Response('Ticket redemption is unavailable', { status: 503 });
  }
  // Production carries the caller's STS token; a deployment without STS keeps the binding-only call.
  const mint = stsFeedAuthFromEnv(env, env.ENVIRONMENT, 'cloud-agent-next', STS_UTS_TICKETS_REDEEM);
  let auth: string | undefined;
  if (mint !== undefined) {
    const signal = AbortSignal.timeout(UTS_TICKET_REDEEM_TIMEOUT_MS);
    try {
      auth =
        ctx === undefined
          ? await mint(signal)
          : await runWithFeedAuthWaitUntil(
              mint,
              work => ctx.waitUntil(work),
              () => mint(signal)
            );
    } catch {
      return new Response('Ticket redemption is unavailable', {
        status: 503,
        headers: { 'Retry-After': '2' },
      });
    }
  }
  const result = await redeemUtsTicket(
    env.UTS_TICKET_REDEEMER,
    ticket,
    {
      audience: target.purpose === 'stream' ? STREAM_TICKET_AUDIENCE : TERMINAL_TICKET_AUDIENCE,
      purpose: target.purpose,
      resource: cloudAgentEntryTicketResource(target),
    },
    auth
  );
  if (result.kind === 'invalid') return new Response('Invalid ticket', { status: 401 });
  if (result.kind === 'unavailable') {
    return new Response('Ticket redemption is unavailable', {
      status: 503,
      headers: result.retryable ? { 'Retry-After': '2' } : undefined,
    });
  }
  return {
    userId: result.accountId,
    organizationId: result.organizationId,
    sid: result.sid,
    redeemedAt: Math.floor(Date.now() / 1000),
    sourceExpiresAt: result.sourceExpiresAt,
  };
}

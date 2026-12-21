import { ticketMappingOfAudience } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';

/**
 * The one liveness predicate for a refresh grant presenting or redeeming a ticket: active grant,
 * device session and account, absolute and idle expiry, an unparented (root) grant, and the
 * bound client. Callers join deviceSessions and accounts before applying it.
 */
export function refreshGrantLiveness(clientId: string) {
  return and(
    eq(refreshGrants.clientId, clientId),
    eq(refreshGrants.status, 'active'),
    eq(deviceSessions.status, 'active'),
    eq(accounts.status, 'active'),
    gt(refreshGrants.expiresAt, sql`now()`),
    gt(refreshGrants.idleExpiresAt, sql`now()`),
    isNull(refreshGrants.parentGrantId)
  );
}

/**
 * Whether a scoped ticket target is allowed: the shared contract mapping for the requested
 * audience must define a grant target whose clients include `clientId`, whose scope matches,
 * and whose purpose matches.
 */
export function scopedTicketTargetAllowed(input: {
  clientId: string;
  audience: string;
  purpose: string;
  scope: string;
}): boolean {
  const mapping = ticketMappingOfAudience(input.audience);
  return (
    mapping !== null &&
    mapping.purpose === input.purpose &&
    mapping.grant !== undefined &&
    mapping.grant.scope === input.scope &&
    mapping.grant.clients.includes(input.clientId)
  );
}

export type TicketEligibility =
  | { outcome: 'eligible' }
  | { outcome: 'consumed' }
  | { outcome: 'expired' }
  | { outcome: 'mismatch'; detail: 'audience mismatch' | 'purpose mismatch' | 'resource mismatch' };

/** One eligibility predicate for ticket prefetch and transactional redemption. */
export function ticketEligibility(
  ticket: {
    status: string;
    unexpired: boolean;
    audience: string;
    purpose: string;
    resource: string | null;
  },
  target: { audience: string; purpose: string; resource: string | null }
): TicketEligibility {
  if (ticket.status === 'consumed') return { outcome: 'consumed' };
  if (!ticket.unexpired) return { outcome: 'expired' };
  if (ticket.audience !== target.audience) {
    return { outcome: 'mismatch', detail: 'audience mismatch' };
  }
  if (ticket.purpose !== target.purpose) {
    return { outcome: 'mismatch', detail: 'purpose mismatch' };
  }
  if (ticket.resource !== target.resource) {
    return { outcome: 'mismatch', detail: 'resource mismatch' };
  }
  return { outcome: 'eligible' };
}

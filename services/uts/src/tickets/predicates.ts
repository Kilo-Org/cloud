import { UTS_TICKET_SCOPE_MAPPING, type UtsTicketPurpose } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';

/**
 * The one refresh-grant liveness predicate: an active grant whose device session and account are
 * active, whose absolute and idle deadlines have not passed, and which is a root grant.
 */
export const liveRefreshGrant = sql`
  ${refreshGrants.status} = 'active'
  AND ${deviceSessions.status} = 'active'
  AND ${accounts.status} = 'active'
  AND ${refreshGrants.expiresAt} > now()
  AND ${refreshGrants.idleExpiresAt} > now()
  AND ${refreshGrants.parentGrantId} IS NULL
`;

export type TicketEligibility =
  | { outcome: 'eligible' }
  | { outcome: 'consumed' }
  | { outcome: 'expired' }
  | {
      outcome: 'mismatch';
      detail: 'audience mismatch' | 'purpose mismatch' | 'resource mismatch';
    };

type TicketState = {
  status: string;
  unexpired: boolean;
  audience: string;
  // Ticket rows also carry the legacy `sign_in` purpose, which no grant can mint.
  purpose: UtsTicketPurpose | 'sign_in';
  resource: string | null;
};

type TicketTarget = {
  audience: string;
  purpose: UtsTicketPurpose;
  resource: string | null;
};

/** The one ticket eligibility evaluation shared by authority prefetch and transactional redemption. */
export function ticketEligibility(ticket: TicketState, target: TicketTarget): TicketEligibility {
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

/**
 * The scoped ticket target a grant mapping allows, derived from `UTS_TICKET_SCOPE_MAPPING` grant
 * entries rather than repeated literals.
 */
export const scopedTicketTargetAllowed = (input: {
  clientId: string;
  audience: string;
  purpose: string;
  scope: string;
}): boolean =>
  Object.values(UTS_TICKET_SCOPE_MAPPING).some(
    mapping =>
      mapping.grant !== undefined &&
      input.purpose === mapping.purpose &&
      input.audience === mapping.audience &&
      input.scope === mapping.grant.scope &&
      mapping.grant.clients.includes(input.clientId)
  );

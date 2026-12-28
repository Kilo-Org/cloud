import { UTS_TICKET_SCOPE_MAPPING, type UtsTicketPurpose } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';
import { preparedHoldAccountMaskSql, refreshGrantLivenessSql } from '../subjects/predicates';

/**
 * Grant-level liveness: the grant and device session are active, the absolute and idle deadlines
 * have not passed, and the grant is a root grant. It says nothing about the account, so callers
 * can tell a temporary prepared-hold mask from a terminal account state.
 */
export const refreshGrantLive = sql`
  ${refreshGrantLivenessSql({
    status: refreshGrants.status,
    deviceStatus: deviceSessions.status,
    expiresAt: refreshGrants.expiresAt,
    idleExpiresAt: refreshGrants.idleExpiresAt,
  })}
  AND ${refreshGrants.parentGrantId} IS NULL
`;

/**
 * The one refresh-grant liveness predicate: a live grant whose account is active.
 */
export const liveRefreshGrant = sql`
  ${refreshGrantLive}
  AND ${accounts.status} = 'active'
`;

/**
 * Ticket issuance pre-read liveness: a live grant whose account is active or is masked by a
 * prepared authority hold that began on an active account. A genuinely blocked account, a hold
 * that began blocked, and a dead or non-root grant still short-circuit before any transaction.
 */
export const issuableRefreshGrant = sql`
  ${refreshGrantLive}
  AND (${accounts.status} = 'active' OR ${preparedHoldAccountMaskSql(accounts.status, accounts.id)})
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

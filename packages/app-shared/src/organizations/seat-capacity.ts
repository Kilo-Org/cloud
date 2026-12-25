import type { OrganizationRole } from './roles';

/**
 * The server's rejection when an invitation would take a seat the organization
 * does not have. Exported as one sentence so a client maps it to its own
 * localized copy instead of rendering the raw server text.
 *
 * `organizations.members.invite` throws it with `PRECONDITION_FAILED`.
 */
export const ORGANIZATION_INVITE_SEAT_LIMIT_REACHED =
  'This organization has no seats left. Add seats before inviting more members.';

/**
 * Organization roles that do not consume an organization seat. Seat usage
 * counts members and pending invitations whose role is not in this list.
 */
export const ORGANIZATION_SEAT_EXEMPT_ROLES: readonly OrganizationRole[] = ['billing_manager'];

/**
 * Whether a membership in `role` takes one of the organization's seats. A
 * billing manager does not: seat usage counts members and pending invitations
 * whose role is not in `ORGANIZATION_SEAT_EXEMPT_ROLES`.
 */
export function inviteConsumesSeat(role: OrganizationRole): boolean {
  return !ORGANIZATION_SEAT_EXEMPT_ROLES.includes(role);
}

export type InviteSeatCapacity = {
  plan: string | undefined;
  requireSeats: boolean | undefined;
  usedSeats: number;
  totalSeats: number;
};

/**
 * Whether the organization can take one more seat-consuming member. Seats only
 * gate a plan that enforces them (`require_seats`), an enterprise plan is never
 * gated, and otherwise a free seat is `total - used > 0`.
 *
 * Web's invite dialog and mobile's invite sheet show this rule, and the invite
 * procedure enforces it; keep the three on one function.
 */
export function hasInviteSeatCapacity({
  plan,
  requireSeats,
  usedSeats,
  totalSeats,
}: InviteSeatCapacity): boolean {
  return requireSeats === false || plan === 'enterprise' || totalSeats - usedSeats > 0;
}

export type SeatCountReadout = {
  seatsEnforced: boolean;
  used: number;
  total: number;
  /** Formats one number for the reader's language. */
  formatNumber: (value: number) => string;
  /** Optional wrapper applied only to the rendered used / total fraction. */
  formatFraction?: (fraction: string) => string;
};

/**
 * The seats row's value: the used-of-total fraction only when the organization
 * enforces seats and actually bought some, otherwise the used count alone.
 * `getOrganizationSeatUsage` answers `seat_count || 0`, so a legacy (or brand
 * new) organization without purchases would otherwise read `3 / 0` — a row
 * that reads as over capacity on creation day. The People table, both mobile
 * seat rows, and the Overview table's enforcing children show this value; the
 * Overview table renders its own `Not required` label for unenforced children.
 * Keep these call sites on one function.
 */
export function seatCountReadout({
  seatsEnforced,
  used,
  total,
  formatNumber,
  formatFraction,
}: SeatCountReadout) {
  if (seatsEnforced && total > 0) {
    const fraction = `${formatNumber(used)} / ${formatNumber(total)}`;
    return formatFraction ? formatFraction(fraction) : fraction;
  }
  return formatNumber(used);
}

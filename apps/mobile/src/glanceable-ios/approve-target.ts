// Dependency-free leaf so the press handler, the baked layout copy, and the
// layout tests share one value without forming an import cycle.
/**
 * The Approve target the Live Activity button carries and the press handler
 * routes. `interaction.ts` re-exports it; the layouts read it through the baked
 * copy because the widget process cannot import module bindings.
 */
export const GLANCEABLE_APPROVE_TARGET = 'approve';

/**
 * The prefix an aggregate Live Activity's Approve target adds before the
 * opaque approval key of the request the button was rendered for. Session
 * cards keep the bare target: they carry their own request in the card props.
 */
export const GLANCEABLE_APPROVE_TARGET_PREFIX = `${GLANCEABLE_APPROVE_TARGET}:`;

/** SHA-256 hex digest: the only form an aggregate target may carry. */
const APPROVAL_KEY_PATTERN = /^[a-f0-9]{64}$/;

/** Encode the bound request identity into an aggregate Live Activity target. */
export function buildAggregateApproveTarget(approvalKey: string): string {
  return `${GLANCEABLE_APPROVE_TARGET_PREFIX}${approvalKey}`;
}

/**
 * Parse the opaque approval key out of an aggregate Approve target. Returns
 * null for anything but the bounded `approve:<64 lowercase hex>` shape, so a
 * malformed or unbound target never reaches the record comparison.
 */
export function parseAggregateApproveTarget(target: string): string | null {
  if (!target.startsWith(GLANCEABLE_APPROVE_TARGET_PREFIX)) {
    return null;
  }
  const approvalKey = target.slice(GLANCEABLE_APPROVE_TARGET_PREFIX.length);
  return APPROVAL_KEY_PATTERN.test(approvalKey) ? approvalKey : null;
}

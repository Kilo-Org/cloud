// Dependency-free leaf so the press handler, the baked layout copy, and the
// layout tests share one value without forming an import cycle.
/**
 * The Approve target the Live Activity button carries and the press handler
 * routes. `interaction.ts` re-exports it; the layouts read it through the baked
 * copy because the widget process cannot import module bindings.
 */
export const GLANCEABLE_APPROVE_TARGET = 'approve';

const APPROVAL_KEY_PATTERN = /^[a-f0-9]{64}$/;

/**
 * The per-session Approve target, binding the displayed request's approval key
 * to the button. The widget layout builds the same string inline because its
 * source is stringified and cannot import this helper.
 */
export function sessionApproveTarget(
  approvalKey: string,
  baseTarget: string = GLANCEABLE_APPROVE_TARGET
): string {
  return `${baseTarget}:${approvalKey}`;
}

/**
 * The approval key a session-card Approve press carried, or null when the
 * target is not a well-formed key-bound session target.
 */
export function parseSessionApproveTarget(
  target: string,
  baseTarget: string = GLANCEABLE_APPROVE_TARGET
): string | null {
  const prefix = `${baseTarget}:`;
  if (!target.startsWith(prefix)) {
    return null;
  }
  const approvalKey = target.slice(prefix.length);
  return APPROVAL_KEY_PATTERN.test(approvalKey) ? approvalKey : null;
}

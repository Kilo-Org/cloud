import { approvalKeySchema } from '@kilocode/app-shared/approval-key';

// Dependency-free leaf so the press handler, the baked layout copy, and the
// layout tests share one value without forming an import cycle.
/**
 * The Approve target the Live Activity button carries and the press handler
 * routes. `interaction.ts` re-exports it; the layouts read it through the baked
 * copy because the widget process cannot import module bindings.
 */
export const GLANCEABLE_APPROVE_TARGET = 'approve';

/** The target one session card's Approve button carries for its request. */
export function formatSessionApproveTarget(approvalKey: string): string {
  return `${GLANCEABLE_APPROVE_TARGET}:${approvalKey}`;
}

/**
 * Read the approval key a session card's Approve target names, or null when
 * the target is not a well-formed session-card target. Bare `approve` belongs
 * to the aggregate card and names no session request.
 */
export function parseSessionApproveTarget(target: string): string | null {
  const prefix = `${GLANCEABLE_APPROVE_TARGET}:`;
  if (!target.startsWith(prefix)) {
    return null;
  }
  const parsed = approvalKeySchema.safeParse(target.slice(prefix.length));
  return parsed.success ? parsed.data : null;
}

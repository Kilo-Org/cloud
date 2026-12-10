import 'server-only';

import { isOrganizationAccessBlocked } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { CodeReviewPlatform, Owner } from './schemas';

/**
 * One countable line per automated review skipped before a review row exists.
 * The line carries a fixed reason and the platform only: no account,
 * organization, repository, review or pull-request identifier.
 */
export const CODE_REVIEW_ADMISSION_SKIPPED_EVENT = 'code_review.admission_skipped';

/** Why the review was skipped. The set is closed so counts never need text matching. */
export const CODE_REVIEW_ADMISSION_SKIPPED_REASON = 'organization_access_blocked';

/**
 * Whether an automated review may start for this owner. A personal owner has no
 * organization gate. An organization whose trial hard-expired without a
 * replacing entitlement is access-blocked: the runtime profile does not list
 * it, so the session could not run a turn.
 *
 * The webhook calls this before it creates a review row, check run or session.
 * The next provider delivery, or the GitHub recovery sweep, re-evaluates it, so
 * renewal needs no cleanup and no stored skip state.
 */
export async function isAutomatedReviewAdmissionBlocked(owner: Owner): Promise<boolean> {
  if (owner.type !== 'org') return false;
  return await isOrganizationAccessBlocked(owner.id);
}

export function logAutomatedReviewAdmissionSkipped(platform: CodeReviewPlatform): void {
  logExceptInTest(
    JSON.stringify({
      event: CODE_REVIEW_ADMISSION_SKIPPED_EVENT,
      reason: CODE_REVIEW_ADMISSION_SKIPPED_REASON,
      platform,
    })
  );
}

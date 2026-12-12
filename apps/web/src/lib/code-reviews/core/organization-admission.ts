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
 * One countable line per automated review whose entitlement lookup failed, so
 * the failure is not confused with a confirmed trial block.
 */
export const CODE_REVIEW_ADMISSION_CHECK_FAILED_EVENT = 'code_review.admission_check_failed';

export const CODE_REVIEW_ADMISSION_CHECK_FAILED_REASON = 'organization_access_lookup_failed';

/**
 * The entitlement answer for one automated review admission. A failed lookup is
 * its own answer, so a transient database error never looks like a trial block.
 */
export type AutomatedReviewAdmission = 'admitted' | 'access_blocked' | 'check_failed';

/**
 * Whether an automated review may start for this owner. A personal owner has no
 * organization gate. An organization whose trial hard-expired without a
 * replacing entitlement is access-blocked: the runtime profile does not list
 * it, so the session could not run a turn.
 *
 * The webhook calls this before it creates a review row, check run or session.
 * The next provider delivery, or the GitHub recovery sweep, re-evaluates it, so
 * renewal needs no cleanup and no stored skip state.
 *
 * A failed read answers `check_failed` and records one line with a fixed reason.
 * The error is not logged or returned: a database error can carry its bound
 * parameters, including the organization id.
 */
export async function readAutomatedReviewAdmission(
  owner: Owner,
  platform: CodeReviewPlatform
): Promise<AutomatedReviewAdmission> {
  if (owner.type !== 'org') return 'admitted';
  try {
    return (await isOrganizationAccessBlocked(owner.id)) ? 'access_blocked' : 'admitted';
  } catch {
    logAutomatedReviewAdmissionCheckFailed(platform);
    return 'check_failed';
  }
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

export function logAutomatedReviewAdmissionCheckFailed(platform: CodeReviewPlatform): void {
  logExceptInTest(
    JSON.stringify({
      event: CODE_REVIEW_ADMISSION_CHECK_FAILED_EVENT,
      reason: CODE_REVIEW_ADMISSION_CHECK_FAILED_REASON,
      platform,
    })
  );
}

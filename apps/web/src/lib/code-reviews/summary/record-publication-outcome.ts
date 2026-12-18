import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import { findKiloReviewComment } from '@/lib/integrations/platforms/github/adapter';
import { resolveBuiltInGitHubAppType } from '@kilocode/db/schema-types';
import {
  claimCodeReviewAttemptPublicationOutcome,
  getCodeReviewAttemptPublicationStatus,
  type RecordPublicationOutcomeResult,
} from '../db/code-reviews';
import {
  classifyCodeReviewPublication,
  hasGenuineCurrentReviewSummary,
} from './publication-status';
import {
  isCodeReviewPublicationProvider,
  logCodeReviewPublicationOutcome,
  type CodeReviewPublicationRecheckResult,
} from './publication-outcome-log';

const PUBLICATION_LOOKUP_TIMEOUT_MS = 10_000;
/**
 * A summary comment can become visible on GitHub a few seconds after the
 * completion callback reports it missing. One re-read after this delay separates
 * that measured false miss from a confirmed one.
 */
export const PUBLICATION_RECHECK_DELAY_MS = 2_000;
/**
 * The re-read, delay included, may add at most this much after the first read
 * ends. It also never passes the shared lookup deadline.
 */
export const PUBLICATION_RECHECK_ADDED_WAIT_MS = 3_000;

export const CODE_REVIEW_PUBLICATION_MISSING_SENTENCE =
  'The review finished, but the summary was not published to GitHub.';
export const CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE =
  'The review finished, but GitHub publication could not be verified.';

class PublicationLookupTimeoutError extends Error {
  constructor() {
    super('publication lookup timed out');
    this.name = 'PublicationLookupTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PublicationLookupTimeoutError()), timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/**
 * Records the GitHub publication outcome for a completed review without
 * touching status, terminal reason, gate, council, analytics, or reactions.
 *
 * The attempt publication status and the review's sentence commit together, the
 * sentence is written only into a null review `error_message`, and a
 * compare-and-set that matched no row is distinguished from a failed write.
 * Every completion delivery that reaches an already-stored outcome still runs so
 * the row can be repaired. A read or write failure is `write_failed`, never a
 * thrown error: the caller must still run its completion effects before any 500.
 */
export async function recordCodeReviewPublicationOutcome(params: {
  attemptId: string;
  reviewId: string;
  platform: string;
  platformIntegrationId: string | null;
  repoFullName: string;
  prNumber: number;
  previousSummaryBody: string | null;
  previousSummaryObserved: boolean | null;
  shouldPublish: boolean;
}): Promise<RecordPublicationOutcomeResult> {
  try {
    const stored = await getCodeReviewAttemptPublicationStatus(params.attemptId);
    if (stored !== null) return 'already_recorded';
  } catch {
    return 'write_failed';
  }

  const claim = async (
    status: CodeReviewPublicationStatus,
    sentence: string | null,
    recheckResult?: CodeReviewPublicationRecheckResult
  ) => {
    const result = await claimCodeReviewAttemptPublicationOutcome({
      attemptId: params.attemptId,
      reviewId: params.reviewId,
      status,
      sentence,
    });
    // The claim is a compare-and-set on a null publication status, so only the
    // delivery that stores the outcome emits the countable event.
    if (result === 'recorded' && isCodeReviewPublicationProvider(params.platform)) {
      logCodeReviewPublicationOutcome({
        provider: params.platform,
        status,
        reviewId: params.reviewId,
        attemptId: params.attemptId,
        ...(recheckResult === undefined ? {} : { recheck: true, recheckResult }),
      });
    }
    return result;
  };

  if (!params.shouldPublish || params.platform !== 'github') {
    return claim(CodeReviewPublicationStatus.NotApplicable, null);
  }

  try {
    if (!params.platformIntegrationId) {
      return claim(CodeReviewPublicationStatus.Unknown, CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE);
    }
    const integration = await getIntegrationById(params.platformIntegrationId);
    const installationId = integration?.platform_installation_id;
    const appType = resolveBuiltInGitHubAppType(integration?.github_app_type);
    if (!installationId || !appType) {
      return claim(CodeReviewPublicationStatus.Unknown, CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE);
    }
    const [owner, repo] = params.repoFullName.split('/');
    const deadline = Date.now() + PUBLICATION_LOOKUP_TIMEOUT_MS;
    const readSummary = (readDeadline: number) =>
      withTimeout(
        findKiloReviewComment(installationId, owner, repo, params.prNumber, appType),
        Math.max(0, readDeadline - Date.now())
      );
    const classify = (summaryBody: string | null) =>
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody,
        previousSummaryBody: params.previousSummaryBody,
        previousSummaryObserved: params.previousSummaryObserved,
      });

    const summary = await readSummary(deadline);
    const firstReadEnd = Date.now();
    let status = classify(summary?.body ?? null);
    let recheckResult: CodeReviewPublicationRecheckResult | undefined;

    if (status === CodeReviewPublicationStatus.Missing) {
      // A first read that found no published summary can still miss one GitHub
      // made visible moments later. One extra read, delay included, adds at most
      // three seconds and never passes the shared lookup deadline. A failed
      // re-read keeps the first read's confirmed miss.
      const recheckDeadline = Math.min(deadline, firstReadEnd + PUBLICATION_RECHECK_ADDED_WAIT_MS);
      const waitMs = Math.min(PUBLICATION_RECHECK_DELAY_MS, recheckDeadline - Date.now());
      if (waitMs > 0) await delay(waitMs);
      if (Date.now() < recheckDeadline) {
        try {
          const reread = await readSummary(recheckDeadline);
          if (reread === null || !hasGenuineCurrentReviewSummary(reread.body)) {
            recheckResult = 'empty';
          } else {
            recheckResult = 'found';
            const rereadStatus = classify(reread.body);
            // Only a summary that differs from the previous one proves this
            // attempt published. An unchanged summary may be an older
            // publication, so it keeps the confirmed miss.
            if (
              rereadStatus === CodeReviewPublicationStatus.Published ||
              rereadStatus === CodeReviewPublicationStatus.Unknown
            ) {
              status = rereadStatus;
            }
          }
        } catch (error) {
          recheckResult = error instanceof PublicationLookupTimeoutError ? 'timeout' : 'error';
        }
      }
    }

    const sentence =
      status === CodeReviewPublicationStatus.Missing
        ? CODE_REVIEW_PUBLICATION_MISSING_SENTENCE
        : status === CodeReviewPublicationStatus.Unknown
          ? CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE
          : null;
    return claim(status, sentence, recheckResult);
  } catch {
    return claim(CodeReviewPublicationStatus.Unknown, CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE);
  }
}

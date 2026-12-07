import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import { findKiloReviewComment } from '@/lib/integrations/platforms/github/adapter';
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
} from './publication-outcome-log';

const PUBLICATION_LOOKUP_TIMEOUT_MS = 10_000;
/**
 * A summary comment can become visible on GitHub a few seconds after the
 * completion callback reports it missing. One re-read after this delay separates
 * that measured false miss from a confirmed one.
 */
export const PUBLICATION_RECHECK_DELAY_MS = 2_000;

export const CODE_REVIEW_PUBLICATION_MISSING_SENTENCE =
  'The review finished, but the summary was not published to GitHub.';
export const CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE =
  'The review finished, but GitHub publication could not be verified.';

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('publication lookup timed out')), timeoutMs);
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
    options: { recheck?: boolean } = {}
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
        ...(options.recheck ? { recheck: true } : {}),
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
    if (!installationId) {
      return claim(CodeReviewPublicationStatus.Unknown, CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE);
    }
    const [owner, repo] = params.repoFullName.split('/');
    const deadline = Date.now() + PUBLICATION_LOOKUP_TIMEOUT_MS;
    const readSummary = () =>
      withTimeout(
        findKiloReviewComment(
          installationId,
          owner,
          repo,
          params.prNumber,
          integration.github_app_type ?? 'standard'
        ),
        Math.max(0, deadline - Date.now())
      );
    const classify = (summaryBody: string | null) =>
      classifyCodeReviewPublication({
        kind: 'summary',
        summaryBody,
        previousSummaryBody: params.previousSummaryBody,
        previousSummaryObserved: params.previousSummaryObserved,
      });

    const summary = await readSummary();
    let status = classify(summary?.body ?? null);
    let rechecked = false;

    if (status === CodeReviewPublicationStatus.Missing) {
      // A first read that found no published summary can still miss one GitHub
      // made visible moments later. One extra read, charged to the same lookup
      // deadline, confirms or corrects that miss. A failed re-read keeps the miss.
      const waitMs = Math.min(PUBLICATION_RECHECK_DELAY_MS, deadline - Date.now());
      if (waitMs > 0) await delay(waitMs);
      if (Date.now() < deadline) {
        rechecked = true;
        try {
          const reread = await readSummary();
          if (reread !== null && hasGenuineCurrentReviewSummary(reread.body)) {
            status = classify(reread.body);
          }
        } catch {
          // The re-read failed, so the first read's confirmed miss stands.
        }
      }
    }

    const sentence =
      status === CodeReviewPublicationStatus.Missing
        ? CODE_REVIEW_PUBLICATION_MISSING_SENTENCE
        : status === CodeReviewPublicationStatus.Unknown
          ? CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE
          : null;
    return claim(status, sentence, { recheck: rechecked });
  } catch {
    return claim(CodeReviewPublicationStatus.Unknown, CODE_REVIEW_PUBLICATION_UNKNOWN_SENTENCE);
  }
}

/** The GitHub REST request a check run update sends, for logs and error messages. */
export const GITHUB_CHECK_RUN_UPDATE_REQUEST =
  'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}';

/** Total time the check run update may spend, including retry backoff. */
export const GITHUB_CHECK_RUN_UPDATE_DEADLINE_MS = 5_000;

/** Why a check run update failed without a final HTTP status to report. */
export type GitHubCheckRunUpdateReason = 'deadline_exceeded';

/** The PATCH loop ran out of its shared time budget. */
export const GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON: GitHubCheckRunUpdateReason =
  'deadline_exceeded';

/**
 * A check run update GitHub could not serve. The message names the request, so a
 * captured error identifies the failing call instead of only GitHub's reply.
 * A `httpStatus` of 404 means the check run or its repository is gone. A `reason`
 * marks failures that have no HTTP status, such as the shared deadline.
 */
export class GitHubCheckRunUpdateError extends Error {
  readonly reason: GitHubCheckRunUpdateReason | undefined;

  constructor(
    readonly httpStatus: number | undefined,
    readonly attempts: number,
    options: { cause?: unknown; reason?: GitHubCheckRunUpdateReason } = {}
  ) {
    super(
      options.reason === GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON
        ? `GitHub check run update failed: ${GITHUB_CHECK_RUN_UPDATE_REQUEST} did not finish ` +
            `within ${GITHUB_CHECK_RUN_UPDATE_DEADLINE_MS} ms after ${attempts} ` +
            `attempt${attempts === 1 ? '' : 's'} (${options.reason})`
        : `GitHub check run update failed: ${GITHUB_CHECK_RUN_UPDATE_REQUEST} answered ` +
            `HTTP ${httpStatus ?? 'unknown'} after ${attempts} attempt${attempts === 1 ? '' : 's'}`,
      { cause: options.cause }
    );
    this.name = 'GitHubCheckRunUpdateError';
    this.reason = options.reason;
  }
}

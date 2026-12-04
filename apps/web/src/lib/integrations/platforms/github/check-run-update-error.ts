/** The GitHub REST request a check run update sends, for logs and error messages. */
export const GITHUB_CHECK_RUN_UPDATE_REQUEST =
  'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}';

/**
 * A check run update GitHub could not serve. The message names the request, so a
 * captured error identifies the failing call instead of only GitHub's reply.
 * A `httpStatus` of 404 means the check run or its repository is gone.
 */
export class GitHubCheckRunUpdateError extends Error {
  constructor(
    readonly httpStatus: number | undefined,
    readonly attempts: number,
    options?: { cause?: unknown }
  ) {
    super(
      `GitHub check run update failed: ${GITHUB_CHECK_RUN_UPDATE_REQUEST} answered ` +
        `HTTP ${httpStatus ?? 'unknown'} after ${attempts} attempt${attempts === 1 ? '' : 's'}`,
      options
    );
    this.name = 'GitHubCheckRunUpdateError';
  }
}

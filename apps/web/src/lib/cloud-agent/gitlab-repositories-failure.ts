import { TRPCError } from '@trpc/server';
import type { GitLabCredentialBrokerStatus } from '@/lib/integrations/platforms/gitlab/credential-errors';

/**
 * Why an organization GitLab repository read failed. `gitlab_status` is the
 * provider's HTTP answer, `credential_broker` is the token service's typed
 * answer, and `other` is anything unexpected. The field names are the ones the
 * structured log line emits, so a reader can attribute a failure from the line
 * alone.
 */
export type GitLabRepositoriesFailure =
  | { kind: 'gitlab_status'; gitlabStatus: number }
  | { kind: 'credential_broker'; brokerStatus: GitLabCredentialBrokerStatus }
  | { kind: 'other'; errorName: string };

/**
 * A provider rate limit or server error and a temporarily unavailable
 * credential broker are conditions a caller can retry. Every other answer
 * needs the connection fixed first.
 */
export function isRetryableGitLabRepositoriesFailure(
  failure: GitLabRepositoriesFailure
): boolean {
  if (failure.kind === 'gitlab_status') {
    return failure.gitlabStatus === 429 || failure.gitlabStatus >= 500;
  }
  if (failure.kind === 'credential_broker') {
    return failure.brokerStatus === 'temporarily_unavailable';
  }
  return false;
}

/**
 * The classified failure of one organization GitLab repository read. It stays a
 * TRPCError with the message the list procedures answered before, so an
 * unhandled path keeps the same status, while `failure` and `cause` preserve
 * why the read failed for the caller that reports it.
 */
export class GitLabRepositoriesFetchError extends TRPCError {
  constructor(
    readonly failure: GitLabRepositoriesFailure,
    cause: unknown
  ) {
    super({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch GitLab repositories',
      cause,
    });
    this.name = 'GitLabRepositoriesFetchError';
  }
}

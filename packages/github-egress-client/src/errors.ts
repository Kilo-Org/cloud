import type { GitHubEgressReason } from './contract';

export type GitHubEgressErrorDetail = {
  reason: GitHubEgressReason;
  /** The egress response status; null when no response arrived. */
  status: number | null;
  /** The same id in the caller's `github_egress_denied` line and the egress log. */
  requestId: string;
  caller: string;
  host: string;
};

/** A typed refusal or transport failure of one call through the GitHub egress. */
export class GitHubEgressError extends Error {
  readonly reason: GitHubEgressReason;
  readonly status: number | null;
  readonly requestId: string;
  readonly caller: string;
  readonly host: string;

  constructor(detail: GitHubEgressErrorDetail, options?: ErrorOptions) {
    super(`GitHub egress failed: ${detail.reason}`, options);
    this.name = 'GitHubEgressError';
    this.reason = detail.reason;
    this.status = detail.status;
    this.requestId = detail.requestId;
    this.caller = detail.caller;
    this.host = detail.host;
  }
}

/**
 * Pure helpers that decide whether a session's stored pull-request link
 * verifiably names a GitHub pull request.
 *
 * A wrong link is worse than no link, so the only accepted evidence is a
 * stored link that the session itself reported plus GitHub facts that agree
 * with it:
 *
 *   - the PR URL stored on the session names the session's repository
 *     (host + owner + name, case-insensitive), and
 *   - the PR's base repository is that same repository, and
 *   - the PR's head repository is that same repository (a fork or another
 *     repo that happens to share the branch name never matches), and
 *   - the PR's head ref is the branch the session reported pushing (its
 *     `pr_head_ref`), or — for a link that carries no head ref — the session's
 *     stored branch, and
 *   - when the session reported a head SHA, GitHub reports that SHA as the PR
 *     head or as one of the PR's commits.
 *
 * A branch name (with repo and tenant) is never on its own enough to link a
 * PR: without a session-reported link there is no candidate, and without a
 * session head SHA the repo + head repo + head ref checks above still have to
 * pass.
 *
 * Everything here is pure so it can be shared by ingest-time validation, the
 * refresh path, and tests without I/O.
 */

import {
  normalizeRepoUrl,
  parsePullRequestUrl,
  parseRepoReference,
  pullRequestUrlMatchesRepo,
  repoReferencesMatch,
  type NormalizedRepo,
  type ParsedPullRequestUrl,
} from '@kilocode/app-shared/cloud-agent';

export {
  normalizeRepoUrl,
  parsePullRequestUrl,
  parseRepoReference,
  pullRequestUrlMatchesRepo,
  repoReferencesMatch,
  type NormalizedRepo,
  type ParsedPullRequestUrl,
};

/** What the session itself reported about its PR link. */
export type SessionPullRequestLink = {
  /** `cli_sessions_v2.pr_url` / `session_pr_link.prUrl`. */
  prUrl?: string | null;
  /** `cli_sessions_v2.pr_number` / `session_pr_link.prNumber`. */
  prNumber?: number | null;
  /** `session_pr_link.headRef`: the branch the session pushed. */
  headRef?: string | null;
  /** `session_pr_link.headSha`: the commit the session pushed to that branch. */
  headSha?: string | null;
};

/** The session's repository identity. */
export type SessionRepoRef = {
  /** `cli_sessions_v2.git_url`. */
  gitUrl?: string | null;
  /** `cli_sessions_v2.git_branch`. */
  gitBranch?: string | null;
};

/**
 * The GitHub facts about a PR, as returned by `fetchPullRequestByNumber`.
 * `commitShas` is `undefined`/`null` when the caller did not request commits.
 */
export type PullRequestFacts = {
  number: number;
  baseRepoFullName?: string | null;
  headRepoFullName?: string | null;
  headRef?: string | null;
  headSha?: string | null;
  commitShas?: readonly string[] | null;
};

export type PullRequestLinkRejectionReason =
  | 'missing_session_repo'
  | 'missing_pr_url'
  | 'pr_url_not_session_repo'
  | 'pr_number_mismatch'
  | 'base_repo_mismatch'
  | 'head_repo_mismatch'
  | 'head_ref_mismatch'
  | 'head_sha_mismatch';

export type PullRequestLinkVerification =
  | {
      verified: true;
      /** Which piece of evidence carried the decision. */
      evidence: 'head_sha' | 'commit_sha' | 'head_ref';
    }
  | { verified: false; reason: PullRequestLinkRejectionReason };

function reject(reason: PullRequestLinkRejectionReason): PullRequestLinkVerification {
  return { verified: false, reason };
}

function normalizeSha(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Decide whether `pullRequest` verifiably is the PR that the session's stored
 * link/head fields name. See the module comment for the evidence contract.
 */
export function verifySessionPullRequestLink(args: {
  sessionRepo: SessionRepoRef;
  link: SessionPullRequestLink;
  pullRequest: PullRequestFacts;
}): PullRequestLinkVerification {
  const { sessionRepo, link, pullRequest } = args;

  const sessionRepoRef = parseRepoReference(sessionRepo.gitUrl);
  if (!sessionRepoRef) {
    return reject('missing_session_repo');
  }

  // The link has to be the one this session reported, and it has to name the
  // session's repository. A branch-name match alone is never a candidate.
  if (!link.prUrl) {
    return reject('missing_pr_url');
  }
  const linkRepoRef = parseRepoReference(link.prUrl);
  if (!linkRepoRef || linkRepoRef.key !== sessionRepoRef.key) {
    return reject('pr_url_not_session_repo');
  }

  if (link.prNumber != null && link.prNumber !== pullRequest.number) {
    return reject('pr_number_mismatch');
  }

  const baseRepoRef = parseRepoReference(pullRequest.baseRepoFullName);
  if (!baseRepoRef || baseRepoRef.key !== sessionRepoRef.key) {
    return reject('base_repo_mismatch');
  }

  const headRepoRef = parseRepoReference(pullRequest.headRepoFullName);
  if (!headRepoRef || headRepoRef.key !== sessionRepoRef.key) {
    return reject('head_repo_mismatch');
  }

  // The PR head ref must be the branch the session reported pushing. The
  // stored session branch is only the fallback for a link that carries no
  // head ref (pre-headRef CLI): a session can push its PR from a branch other
  // than the one recorded as its `git_branch`.
  const expectedRef = link.headRef || sessionRepo.gitBranch;
  if (!expectedRef || !pullRequest.headRef || pullRequest.headRef !== expectedRef) {
    return reject('head_ref_mismatch');
  }

  const sessionHeadSha = normalizeSha(link.headSha);
  if (sessionHeadSha) {
    // With a head SHA, GitHub must confirm it as the PR head or one of the PR's
    // commits. Without the commit list we cannot confirm a non-head SHA, so a
    // mismatch is rejected rather than assumed.
    const prHeadSha = normalizeSha(pullRequest.headSha);
    if (prHeadSha && prHeadSha === sessionHeadSha) {
      return { verified: true, evidence: 'head_sha' };
    }
    const commitShas = pullRequest.commitShas;
    if (commitShas && commitShas.some(sha => normalizeSha(sha) === sessionHeadSha)) {
      return { verified: true, evidence: 'commit_sha' };
    }
    return reject('head_sha_mismatch');
  }

  // Older CLI without a head SHA: repo + head repo + head ref are the strongest
  // evidence available, and they must all hold. Never branch alone.
  return { verified: true, evidence: 'head_ref' };
}

/** Convenience boolean form of {@link verifySessionPullRequestLink}. */
export function isSessionPullRequestLinkVerified(args: {
  sessionRepo: SessionRepoRef;
  link: SessionPullRequestLink;
  pullRequest: PullRequestFacts;
}): boolean {
  return verifySessionPullRequestLink(args).verified;
}

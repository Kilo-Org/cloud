import * as z from 'zod';
import { getPrObservationSummary, prObservationSummarySchema } from './pr-observations';

/** GitHub owner (user or organization) names: alphanumerics and hyphens. */
export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9-]+$/;

/** GitHub repository names: alphanumerics, hyphens, underscores and dots. */
export const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+$/;

export function isGitHubOwnerName(value: string): boolean {
  return GITHUB_OWNER_PATTERN.test(value);
}

export function isGitHubRepositoryName(value: string): boolean {
  return GITHUB_REPOSITORY_PATTERN.test(value);
}

const GITHUB_WEB_HOSTS = new Set(['github.com', 'www.github.com']);
const FALLBACK_HOST = 'github.com';
const PULL_PATH_RE = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/i;

function isGitHubWebHost(host: string): boolean {
  return GITHUB_WEB_HOSTS.has(host);
}

export type NormalizedRepo = {
  /** Lower-cased host, for example `github.com`. */
  host: string;
  /** Lower-cased owner (user or organization). */
  owner: string;
  /** Lower-cased repository name. */
  repo: string;
  /** `owner/repo`, lower-cased. */
  fullName: string;
  /** Canonical `https://host/owner/repo`. */
  url: string;
  /** `${host}/${owner}/${repo}`, lower-cased. The comparison key. */
  key: string;
};

export type ParsedPullRequestUrl = {
  host: string;
  owner: string;
  repo: string;
  /** PR number parsed from the URL. */
  number: number;
  /** Canonical `https://host/owner/repo`. */
  repoUrl: string;
};

function normalizedRepo(host: string, owner: string, repo: string): NormalizedRepo | null {
  const normalizedHost = (host || FALLBACK_HOST).toLowerCase();
  const normalizedOwner = owner.trim().toLowerCase();
  const normalizedRepoName = repo.trim().toLowerCase();
  if (!normalizedOwner || !normalizedRepoName) return null;
  if (
    isGitHubWebHost(normalizedHost) &&
    (!isGitHubOwnerName(normalizedOwner) || !isGitHubRepositoryName(normalizedRepoName))
  ) {
    return null;
  }
  return {
    host: normalizedHost,
    owner: normalizedOwner,
    repo: normalizedRepoName,
    fullName: `${normalizedOwner}/${normalizedRepoName}`,
    url: `https://${normalizedHost}/${normalizedOwner}/${normalizedRepoName}`,
    key: `${normalizedHost}/${normalizedOwner}/${normalizedRepoName}`,
  };
}

function buildRepo(host: string, rawPath: string): NormalizedRepo | null {
  const path = rawPath
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/pull\/\d+(?:\/.*)?$/i, '');
  const withoutLeading = path.replace(/^\/+/, '');
  const segments = withoutLeading.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  const owner = segments[segments.length - 2];
  const repo = segments[segments.length - 1];
  if (!owner || !repo) return null;
  return normalizedRepo(host, owner, repo);
}

/**
 * Parse a repository reference — a clone URL (`https`, `ssh`, `git@` SCP
 * form, with or without `.git`), an `owner/repo` full name, a `host/owner/repo`
 * path, or a pull-request URL — into a canonical, case-insensitive reference.
 */
export function parseRepoReference(value: string | null | undefined): NormalizedRepo | null {
  if (!value) return null;
  const raw = value.trim();
  if (!raw) return null;

  const scp = raw.match(/^([^@\s/]+)@([^:/\s]+):(.+)$/);
  if (scp) {
    return buildRepo(scp[2] ?? '', scp[3] ?? '');
  }

  if (raw.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    return buildRepo(parsed.hostname, parsed.pathname);
  }

  const clean = raw.split(/[?#]/, 1)[0] ?? '';
  const parts = clean
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (parts.length === 2) {
    return buildRepo(FALLBACK_HOST, parts.join('/'));
  }
  if (parts.length >= 3) {
    return buildRepo(parts[0] ?? '', parts.slice(1).join('/'));
  }
  return null;
}

/** Normalize any repo/PR reference to canonical `https://host/owner/repo`, or `null`. */
export function normalizeRepoUrl(value: string | null | undefined): string | null {
  return parseRepoReference(value)?.url ?? null;
}

/** True when two repo references name the same host + owner + repo. */
export function repoReferencesMatch(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const left = parseRepoReference(a);
  const right = parseRepoReference(b);
  return left !== null && right !== null && left.key === right.key;
}

/** True when a stored pull-request URL names the given repository. */
export function pullRequestUrlMatchesRepo(
  prUrl: string | null | undefined,
  repoUrl: string | null | undefined
): boolean {
  const parsed = parsePullRequestUrl(prUrl);
  return parsed !== null && repoReferencesMatch(parsed.repoUrl, repoUrl);
}

type PullRequestLocation = { host: string; owner: string; repo: string; number: number };

function parsePullRequestLocation(value: string | null | undefined): PullRequestLocation | null {
  if (!value) return null;
  const raw = value.trim();
  if (!raw) return null;

  let candidate: string;
  const scp = raw.match(/^git@([^:]+):(.+)$/);
  if (scp) {
    const host = scp[1];
    const path = scp[2];
    if (!host || !path) return null;
    candidate = `ssh://git@${host.toLowerCase()}/${path.replace(/^\/+/, '')}`;
  } else if (raw.includes('://')) {
    candidate = raw;
  } else if (/^[^/?#]+\/[^/?#]+\/pull\//i.test(raw)) {
    candidate = `https://${FALLBACK_HOST}/${raw}`;
  } else {
    candidate = `https://${raw}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const match = parsed.pathname.match(PULL_PATH_RE);
  if (!match) return null;
  const [, owner, rawRepo, numberStr] = match;
  if (!owner || !rawRepo || !numberStr) return null;
  const repo = rawRepo.replace(/\.git$/i, '');
  if (!repo) return null;
  const number = Number(numberStr);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  if (isGitHubWebHost(host) && (!isGitHubOwnerName(owner) || !isGitHubRepositoryName(repo))) {
    return null;
  }
  return { host, owner, repo, number };
}

/**
 * Parse `https://host/owner/repo/pull/123` (or the same without a scheme) into
 * its repository reference and PR number. Returns `null` for anything that is
 * not a pull-request URL.
 */
export function parsePullRequestUrl(value: string | null | undefined): ParsedPullRequestUrl | null {
  const location = parsePullRequestLocation(value);
  if (!location) return null;
  const repoRef = buildRepo(location.host, `${location.owner}/${location.repo}`);
  if (!repoRef) return null;
  return {
    host: repoRef.host,
    owner: repoRef.owner,
    repo: repoRef.repo,
    number: location.number,
    repoUrl: repoRef.url,
  };
}

/**
 * Parse a GitHub repository URL into `{ owner, repo }`, preserving casing.
 * Accepts https, http, ssh and SCP clone URL forms with trailing slashes,
 * `.git` suffixes, queries and fragments.
 */
export function parseGitHubRepositoryUrl(value: string): { owner: string; repo: string } | null {
  const raw = value.trim();
  if (!raw) return null;

  let host: string;
  let path: string;
  const sshMatch = raw.match(/^git@([^:]+):(.+)$/);
  if (sshMatch) {
    const sshHost = sshMatch[1];
    const sshPath = sshMatch[2];
    if (!sshHost || !sshPath) return null;
    host = sshHost.toLowerCase();
    path = sshPath;
  } else {
    if (!raw.includes('://')) return null;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
      return null;
    }
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname;
  }

  if (!isGitHubWebHost(host)) return null;
  const cleaned = path
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  const [owner, repo] = segments;
  if (!owner || !repo || !isGitHubOwnerName(owner) || !isGitHubRepositoryName(repo)) {
    return null;
  }
  return { owner, repo };
}

export const PR_STATES = ['open', 'draft', 'merged', 'closed'] as const;
export type PrState = (typeof PR_STATES)[number];

export const PR_REVIEW_DECISIONS = ['approved', 'changes_requested', 'review_required'] as const;
export type PrReviewDecision = (typeof PR_REVIEW_DECISIONS)[number];

const PR_HEAD_SHA_PATTERN = /^[a-f\d]{40}$/i;

/**
 * Shared wire schema and formatters for a session's associated PR, used by
 * the web session router, the Cloud Agent Worker and the client SDK.
 */
export const associatedPrSchema = z.object({
  url: z.string(),
  number: z.number(),
  state: z.string(),
  title: z.string().nullable(),
  headSha: z.string().nullable(),
  observations: prObservationSummarySchema.nullable(),
  lastSyncedAt: z.string(),
  reviewDecision: z.enum(PR_REVIEW_DECISIONS).nullable(),
  // True when this PR's review decision has not landed yet: either the webhook
  // flagged the cache row for an async fetch, or the row is a pending partial
  // built without a cache row (true by default). Clients can poll the list
  // endpoint while any row reports pending=true to surface review-decision
  // badges shortly after they become available.
  reviewDecisionPending: z.boolean(),
  // Host platform of the linked PR (e.g. 'github'). Always present when an
  // associatedPr is returned.
  platform: z.string(),
  baseRef: z.string().nullable(),
  stackNumber: z.number().nullable(),
  stackPosition: z.number().nullable(),
  stackSize: z.number().nullable(),
});
export type AssociatedPr = z.infer<typeof associatedPrSchema>;

/**
 * Backward-compatible shape for older Worker and SDK payloads: the fields added
 * after the original contract are optional, and the platform was not always
 * reported. Web responses always satisfy the required shape above.
 */
export const associatedPrBackwardCompatSchema = associatedPrSchema.extend({
  platform: associatedPrSchema.shape.platform.optional(),
  observations: associatedPrSchema.shape.observations.optional(),
  baseRef: associatedPrSchema.shape.baseRef.optional(),
  stackNumber: associatedPrSchema.shape.stackNumber.optional(),
  stackPosition: associatedPrSchema.shape.stackPosition.optional(),
  stackSize: associatedPrSchema.shape.stackSize.optional(),
});
export type AssociatedPrBackwardCompat = z.infer<typeof associatedPrBackwardCompatSchema>;

export type AssociatedPrRow = {
  pr_url: string | null;
  pr_number: number | null;
  pr_state: string | null;
  pr_title: string | null;
  pr_head_sha: string | null;
  pr_observations?: unknown;
  pr_last_synced_at: string | null;
  pr_review_decision: string | null;
  review_decision_pending: boolean | null;
  pr_base_ref?: string | null;
  stack_number?: number | null;
  stack_position?: number | null;
  stack_size?: number | null;
  /**
   * True when the row is the PR of the session's Cloud Agent workspace (a PR
   * on the workspace's repository and branch) rather than the session's own
   * reported link.
   */
  pr_from_workspace?: boolean | null;
};

/**
 * The session's stored PR link (cli_sessions_v2.platform / pr_url / pr_number)
 * plus its updated_at and verified-at, used for the pending-partial
 * lastSyncedAt and to gate the live cache fields.
 */
export type SessionPrFields = {
  platform: string | null;
  pr_url: string | null;
  pr_number: number | null;
  updated_at: string | null;
  /**
   * `cli_sessions_v2.git_url`. A pending link is only surfaced when it names
   * this repository; an unparseable or mismatched link is no evidence.
   */
  git_url: string | null;
  /**
   * `cli_sessions_v2.pr_link_verified_at`. Non-null lets the read path serve
   * the matching cache row's live fields; null means the link has not been
   * verified against GitHub and must not be shown.
   */
  pr_link_verified_at: string | null;
};

/**
 * Parse a GitHub pull-request URL into `{ owner, repo, number }`, preserving
 * casing. Returns `null` for non-GitHub hosts, URLs that do not resolve to
 * `owner/repo/pull/N`, owner or repo values outside GitHub's name charset,
 * and non-positive or non-safe PR numbers. Accepts a trailing subpath (e.g.
 * `/files`), query string, fragment, trailing slash and scheme-less forms.
 */
export function parseGitHubPrUrl(
  url: string
): { owner: string; repo: string; number: number } | null {
  const location = parsePullRequestLocation(url);
  if (!location || !isGitHubWebHost(location.host)) return null;
  return { owner: location.owner, repo: location.repo, number: location.number };
}

export function normalizePrState(value: string | null | undefined): PrState | null {
  return value === 'open' || value === 'draft' || value === 'merged' || value === 'closed'
    ? value
    : null;
}

export function normalizePrReviewDecision(
  value: string | null | undefined
): PrReviewDecision | null {
  return value === 'approved' || value === 'changes_requested' || value === 'review_required'
    ? value
    : null;
}

export function isPrReviewDecisionPending(value: boolean | null | undefined): boolean {
  return value === true;
}

export function normalizePrHeadSha(value: string | null | undefined): string | null {
  return typeof value === 'string' && PR_HEAD_SHA_PATTERN.test(value) ? value : null;
}

export function normalizePrTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

/**
 * Format a cache row into the associatedPr shape. Returns null when the cache
 * row has no PR. `platform` is supplied by the caller.
 */
function formatCacheRow(
  cache: AssociatedPrRow,
  platform: string,
  normalizeCacheTimestamp: boolean
): AssociatedPr | null {
  if (
    cache.pr_url === null ||
    cache.pr_number === null ||
    cache.pr_state === null ||
    cache.pr_last_synced_at === null
  ) {
    return null;
  }
  const reviewDecision = normalizePrReviewDecision(cache.pr_review_decision);
  return {
    url: cache.pr_url,
    number: cache.pr_number,
    state: cache.pr_state,
    title: cache.pr_title,
    headSha: cache.pr_head_sha,
    observations: getPrObservationSummary(cache.pr_observations, cache.pr_head_sha),
    lastSyncedAt: normalizeCacheTimestamp
      ? normalizePrTimestamp(cache.pr_last_synced_at)
      : cache.pr_last_synced_at,
    reviewDecision,
    reviewDecisionPending: isPrReviewDecisionPending(cache.review_decision_pending),
    platform,
    baseRef: cache.pr_base_ref ?? null,
    stackNumber: cache.stack_number ?? null,
    stackPosition: cache.stack_position ?? null,
    stackSize: cache.stack_size ?? null,
  };
}

/**
 * Build the pending partial for a session whose own stored link is verified but
 * whose per-PR cache row is missing or names a different PR. Carries only the
 * session's own link fields; never another PR's cache fields.
 */
function pendingPartialFromSession(
  session: SessionPrFields,
  reviewDecisionPending: boolean
): AssociatedPr | null {
  if (session.pr_url === null) {
    return null;
  }
  const url = session.pr_url;
  const parsed = parseGitHubPrUrl(url);
  return {
    url,
    number: session.pr_number ?? parsed?.number ?? 0,
    state: 'unknown',
    title: null,
    headSha: null,
    observations: null,
    lastSyncedAt: session.updated_at
      ? normalizePrTimestamp(session.updated_at)
      : new Date().toISOString(),
    reviewDecision: null,
    reviewDecisionPending,
    platform: session.platform ?? 'github',
    baseRef: null,
    stackNumber: null,
    stackPosition: null,
    stackSize: null,
  };
}

/**
 * Compare two PR URLs as the same pull request, ignoring trailing subpath,
 * query, fragment, and trailing slash. A stored link like
 * `.../pull/7/files` names the same PR as the canonical cache URL
 * `.../pull/7`.
 */
export function samePullRequest(sessionUrl: string, cacheUrl: string): boolean {
  if (sessionUrl === cacheUrl) return true;
  const s = parseGitHubPrUrl(sessionUrl);
  const c = parseGitHubPrUrl(cacheUrl);
  return (
    s !== null &&
    c !== null &&
    s.owner.toLowerCase() === c.owner.toLowerCase() &&
    s.repo.toLowerCase() === c.repo.toLowerCase() &&
    s.number === c.number
  );
}

/**
 * Format the associated PR for a session. The link must be the session's own
 * stored link and it must have passed GitHub verification; otherwise no PR is
 * shown.
 *
 *   1. Verified session link matches the cache PR → live cache fields.
 *   2. Verified session link, cache missing or for a different PR → pending
 *      partial (the session's own URL/number, state `unknown`, never the other
 *      PR's cache fields).
 *   3. No stored link, or a stored link GitHub has not verified
 *      (`pr_link_verified_at` NULL) → `null`. An unverified link is a guess, so
 *      it is never surfaced as a badge or an Open-on-GitHub link; a wrong link
 *      is worse than no link.
 *
 * The one exception is a Cloud Agent workspace's PR (`pr_from_workspace`): a
 * PR on the branch the workspace has checked out belongs to every chat in it,
 * so it is shown without a link of the chat's own. Outside workspaces there is
 * no branch-name fallback: a session with no stored link shows no PR, however
 * fresh the cache row for its branch happens to be.
 */
export function formatAssociatedPr(
  session: SessionPrFields,
  cache: AssociatedPrRow,
  opts?: { partialReviewDecisionPending?: boolean; normalizeCacheTimestamp?: boolean }
): AssociatedPr | null {
  const normalizeCacheTimestamp = opts?.normalizeCacheTimestamp === true;
  if (cache.pr_from_workspace === true) {
    return formatCacheRow(cache, 'github', normalizeCacheTimestamp);
  }
  if (session.pr_url === null || session.pr_link_verified_at === null) {
    return null;
  }
  if (cache.pr_url !== null && samePullRequest(session.pr_url, cache.pr_url)) {
    return formatCacheRow(cache, session.platform ?? 'github', normalizeCacheTimestamp);
  }
  return pendingPartialFromSession(session, opts?.partialReviewDecisionPending ?? true);
}

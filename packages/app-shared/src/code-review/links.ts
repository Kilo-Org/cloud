import type { CodeReviewPlatform } from './enums';
import type { ManualReviewPlatform } from './platform-capabilities';

// A review URL names the repository path, the platform's review segment, and
// optionally a sub-page of that review: GitHub `/pull/<n>/files`, GitLab
// `/-/merge_requests/<n>/diffs`, Bitbucket `/pull-requests/<n>/diff`. Only the
// URL path may hold the review segment; the same text inside a query string or
// fragment is page state, not the review. Any trailing path segments are
// accepted rather than an allow-list, because providers keep adding sub-tabs
// and the server re-reads the review from the provider, so a wrong segment
// costs a lookup, not a wrong review.
const REVIEW_PATH_PATTERNS: Record<CodeReviewPlatform, RegExp> = {
  github: /^(\/[^/]+\/[^/]+)\/pull\/([^/]+)(?:\/[^/]+)*\/?$/,
  gitlab: /^(\/[^/]+(?:\/[^/]+)*?)\/-\/merge_requests\/([^/]+)(?:\/[^/]+)*\/?$/,
  bitbucket: /^(\/[^/]+\/[^/]+)\/pull-requests\/([^/]+)(?:\/[^/]+)*\/?$/,
};

type CodeReviewUrlParts = {
  /** `scheme://authority`, empty for a bare path. */
  head: string;
  /** The path, without any query string or fragment. */
  path: string;
};

// Split without the WHATWG URL constructor: this module also runs on React
// Native, where the URL globals are not guaranteed. A bare path keeps its
// whole string as the path, so a caller can still check path shapes alone.
function splitCodeReviewUrl(url: string): CodeReviewUrlParts {
  const pathEnd = url.search(/[?#]/);
  const beforeQuery = pathEnd === -1 ? url : url.slice(0, pathEnd);
  const authority = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(beforeQuery);
  const head = authority ? authority[0] : '';
  return { head, path: beforeQuery.slice(head.length) };
}

function parsePositiveReviewNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 1 ? number : null;
}

function matchReviewPathShape(
  platform: CodeReviewPlatform,
  path: string
): { repositoryPath: string; reviewNumberText: string } | null {
  const match = REVIEW_PATH_PATTERNS[platform].exec(path);
  if (!match) {
    return null;
  }
  return { repositoryPath: match[1] ?? '', reviewNumberText: match[2] ?? '' };
}

export function getCodeReviewRepositoryUrl(
  platform: CodeReviewPlatform,
  reviewUrl: string
): string {
  const { head, path } = splitCodeReviewUrl(reviewUrl);
  const shape = matchReviewPathShape(platform, path);
  if (shape === null || parsePositiveReviewNumber(shape.reviewNumberText) === null) {
    return reviewUrl;
  }
  // The query and fragment address the review view — a sub-tab, a comment
  // anchor — not the repository, so the derived link stops at the repository
  // path.
  return `${head}${shape.repositoryPath}`;
}

// Exposes the path-shape check underlying getCodeReviewRepositoryUrl as a
// standalone predicate. Manual-review validation uses parseManualReviewUrl
// below; this predicate stays path-only for repository-link derivation.
export function matchesCodeReviewUrlSuffix(platform: CodeReviewPlatform, url: string): boolean {
  const shape = matchReviewPathShape(platform, splitCodeReviewUrl(url).path);
  return shape !== null && parsePositiveReviewNumber(shape.reviewNumberText) !== null;
}

export type ManualReviewUrlParseErrorReason =
  | 'invalid-url'
  | 'unsupported-protocol'
  | 'insecure-protocol'
  | 'wrong-host'
  | 'invalid-path'
  | 'invalid-review-number';

export type ParsedManualReviewUrl =
  | {
      ok: true;
      platform: 'github';
      origin: string;
      hostname: string;
      owner: string;
      repo: string;
      reviewNumber: number;
    }
  | {
      ok: true;
      platform: 'gitlab';
      origin: string;
      hostname: string;
      projectPath: string;
      reviewNumber: number;
    };

export type ManualReviewUrlParseResult =
  | ParsedManualReviewUrl
  | { ok: false; reason: ManualReviewUrlParseErrorReason };

const URL_AUTHORITY_PATTERN = /^(?:[^@/\s]*@)?(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::(\d+))?$/;

/**
 * The single manual-review URL validator shared by the web and mobile forms
 * and the server. Accepts only HTTPS review URLs: GitHub URLs must use
 * github.com, GitLab URLs may use any connected HTTPS host, review numbers
 * must be positive safe integers, and links copied from a review sub-page
 * stay valid.
 */
export function parseManualReviewUrl(
  platform: ManualReviewPlatform,
  url: string
): ManualReviewUrlParseResult {
  const { head, path } = splitCodeReviewUrl(url.trim());
  const schemeMatch = /^([a-z][a-z\d+.-]*):\/\//i.exec(head);
  const schemeText = schemeMatch?.[1];
  if (!schemeMatch || !schemeText) {
    return { ok: false, reason: 'invalid-url' };
  }
  const scheme = schemeText.toLowerCase();
  const authority = head.slice(schemeMatch[0].length);
  const authorityMatch = URL_AUTHORITY_PATTERN.exec(authority);
  const hostnameText = authorityMatch?.[1];
  if (!authorityMatch || !hostnameText) {
    return { ok: false, reason: 'invalid-url' };
  }
  const hostname = hostnameText.toLowerCase();
  const port = authorityMatch[2];
  if (hostname.length === 0 || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
    return { ok: false, reason: 'invalid-url' };
  }
  if (scheme !== 'https') {
    return { ok: false, reason: scheme === 'http' ? 'insecure-protocol' : 'unsupported-protocol' };
  }
  if (platform === 'github' && hostname !== 'github.com') {
    return { ok: false, reason: 'wrong-host' };
  }
  const shape = matchReviewPathShape(platform, path);
  if (shape === null) {
    return { ok: false, reason: 'invalid-path' };
  }
  const reviewNumber = parsePositiveReviewNumber(shape.reviewNumberText);
  if (reviewNumber === null) {
    return { ok: false, reason: 'invalid-review-number' };
  }
  const origin =
    port !== undefined && port !== '443' ? `https://${hostname}:${port}` : `https://${hostname}`;
  if (platform === 'github') {
    const repositoryMatch = /^\/([^/]+)\/([^/]+)$/.exec(shape.repositoryPath);
    const owner = repositoryMatch?.[1];
    const repo = repositoryMatch?.[2];
    if (!repositoryMatch || !owner || !repo) {
      return { ok: false, reason: 'invalid-path' };
    }
    return {
      ok: true,
      platform: 'github',
      origin,
      hostname,
      owner,
      repo,
      reviewNumber,
    };
  }
  return {
    ok: true,
    platform: 'gitlab',
    origin,
    hostname,
    projectPath: shape.repositoryPath.slice(1),
    reviewNumber,
  };
}

export function getCodeReviewJobsHref(
  platform: CodeReviewPlatform,
  organizationId?: string | null
): string {
  // Avoid URLSearchParams here — this module also runs on React Native,
  // where it isn't guaranteed to be globally available. Behavior-identical
  // to the ported URLSearchParams version for our fixed platform literals
  // (all plain ASCII, nothing that needs percent-encoding).
  const query = organizationId ? `platform=${platform}&view=jobs` : `platform=${platform}`;

  const basePath = organizationId
    ? `/organizations/${organizationId}/code-reviews`
    : '/code-reviews';
  return `${basePath}?${query}`;
}

// Detail (single-job) link. Keep the org prefix so the left-nav workspace,
// which is derived purely from the URL path (see useUrlOrganizationId), stays
// on the owning organization instead of silently falling back to Personal.
export function getCodeReviewDetailHref(reviewId: string, organizationId?: string | null): string {
  return organizationId
    ? `/organizations/${organizationId}/code-reviews/${reviewId}`
    : `/code-reviews/${reviewId}`;
}

import type { CodeReviewPlatform } from '@kilocode/app-shared/code-review';

/**
 * Git URL Utilities
 *
 * Pure utility functions for parsing and extracting information from git URLs.
 * This module has no dependencies on other cloud-agent-next modules to avoid circular imports.
 */

export {
  buildRepoBrowseUrl,
  detectGitPlatform,
  extractRepoFromGitUrl,
} from '@kilocode/app-shared/git-url-project';

export type GitPlatform = CodeReviewPlatform;

export type GitPlatformUrlMatch = {
  url: string;
  start: number;
  end: number;
};

export type GitPlatformUrlScanCache = {
  prompt: string;
  matches: GitPlatformUrlMatch[];
  updatedAt: number;
};

export type GitPlatformUrlScanResult = {
  matches: GitPlatformUrlMatch[];
  fullScan: boolean;
};

/** Prompt URL caches are short-lived and only reused for rapid successive edits. */
export const GIT_PLATFORM_URL_SCAN_TTL_MS = 30_000;

const GIT_PLATFORM_URL_PATTERN =
  /https?:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[^\s)>\]]+/g;

function isUrlBoundary(character: string): boolean {
  return /\s/.test(character) || character === ')' || character === '>' || character === ']';
}

function collectGitPlatformUrlMatches(text: string, offset: number): GitPlatformUrlMatch[] {
  const matches: GitPlatformUrlMatch[] = [];
  GIT_PLATFORM_URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GIT_PLATFORM_URL_PATTERN.exec(text)) !== null) {
    const raw = match[0];
    const start = offset + match.index;
    matches.push({
      url: raw.replace(/[.,;:!?]+$/, ''),
      start,
      end: start + raw.length,
    });
  }
  GIT_PLATFORM_URL_PATTERN.lastIndex = 0;
  return matches;
}

export function findGitPlatformUrlMatches(text: string): GitPlatformUrlMatch[] {
  return collectGitPlatformUrlMatches(text, 0);
}

/**
 * Find all GitHub, GitLab, or Bitbucket URLs in free-form text, in order of appearance.
 *
 * Useful for detecting when a user pastes links to issues, PRs, etc.
 * Returns all matches so the caller can iterate and pick the first one
 * that corresponds to a connected repository.
 */
export function findAllGitPlatformUrls(text: string): string[] {
  return findGitPlatformUrlMatches(text).map(match => match.url);
}

function fullScanResult(prompt: string): GitPlatformUrlScanResult {
  return { matches: findGitPlatformUrlMatches(prompt), fullScan: true };
}

function countCommonPrefix(previous: string, next: string): number {
  const limit = Math.min(previous.length, next.length);
  let prefix = 0;
  while (prefix < limit && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix += 1;
  }
  return prefix;
}

function countCommonSuffix(previous: string, next: string, maximum: number): number {
  const limit = Math.min(maximum, previous.length, next.length);
  let suffix = 0;
  while (
    suffix < limit &&
    previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  return suffix;
}

function findChangePrefix(previous: string, next: string): number {
  // Fast paths for the common edits (typing or deleting at the end).
  if (next.startsWith(previous)) return previous.length;
  if (previous.startsWith(next)) return next.length;
  return countCommonPrefix(previous, next);
}

/**
 * Update git URL matches for the next prompt value, reusing the previous scan
 * cache when possible. Edits only rescan the token that changed; everything
 * outside that token is preserved and shifted when text length changed.
 * Returns a full scan when the cache is missing/expired or an edit cannot be
 * applied safely.
 */
export function updateGitPlatformUrlMatches(
  previous: GitPlatformUrlScanCache | null | undefined,
  nextPrompt: string,
  now: number = Date.now()
): GitPlatformUrlScanResult {
  if (
    !previous ||
    !Number.isFinite(previous.updatedAt) ||
    now - previous.updatedAt > GIT_PLATFORM_URL_SCAN_TTL_MS ||
    now < previous.updatedAt
  ) {
    return fullScanResult(nextPrompt);
  }

  if (previous.prompt === nextPrompt) {
    return { matches: previous.matches, fullScan: false };
  }

  const previousPrompt = previous.prompt;
  const prefix = findChangePrefix(previousPrompt, nextPrompt);
  const suffix = countCommonSuffix(
    previousPrompt,
    nextPrompt,
    Math.min(previousPrompt.length, nextPrompt.length) - prefix
  );
  const previousChangeEnd = previousPrompt.length - suffix;
  const nextChangeEnd = nextPrompt.length - suffix;

  let scanStart = prefix;
  while (scanStart > 0 && !isUrlBoundary(previousPrompt[scanStart - 1])) {
    scanStart -= 1;
  }

  let previousScanEnd = previousChangeEnd;
  while (
    previousScanEnd < previousPrompt.length &&
    !isUrlBoundary(previousPrompt[previousScanEnd])
  ) {
    previousScanEnd += 1;
  }

  let nextScanEnd = nextChangeEnd;
  while (nextScanEnd < nextPrompt.length && !isUrlBoundary(nextPrompt[nextScanEnd])) {
    nextScanEnd += 1;
  }

  const delta = nextPrompt.length - previousPrompt.length;
  // The common prefix/suffix boundaries expand symmetrically. If they do not,
  // an edit touched a boundary unexpectedly and a full scan is safer.
  if (nextScanEnd - previousScanEnd !== delta) {
    return fullScanResult(nextPrompt);
  }
  if (scanStart < 0 || previousScanEnd > previousPrompt.length || nextScanEnd > nextPrompt.length) {
    return fullScanResult(nextPrompt);
  }

  for (const match of previous.matches) {
    const crossesStart = match.start < scanStart && match.end > scanStart;
    const crossesEnd = match.start < previousScanEnd && match.end > previousScanEnd;
    if (crossesStart || crossesEnd) {
      return fullScanResult(nextPrompt);
    }
  }

  const before = previous.matches.filter(match => match.end <= scanStart);
  const after = previous.matches
    .filter(match => match.start >= previousScanEnd)
    .map(match => ({
      url: match.url,
      start: match.start + delta,
      end: match.end + delta,
    }));
  const scanned = collectGitPlatformUrlMatches(nextPrompt.slice(scanStart, nextScanEnd), scanStart);

  return { matches: [...before, ...scanned, ...after], fullScan: false };
}

#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA_RE = /^[0-9a-f]{40}$/;

function runGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function isValidCommit(sha, git = runGit) {
  if (!SHA_RE.test(sha) || sha === ZERO_SHA) return false;
  return git(['rev-parse', '--verify', `${sha}^{commit}`]) !== '';
}

/**
 * Resolve the exact diff base SHA for CI change detection.
 *
 * - pull_request: when HEAD is GitHub's synthetic 2-parent merge commit whose
 *   second parent equals PR_HEAD_SHA (`refs/pull/N/merge`), HEAD^1 is the
 *   exact target-branch commit HEAD was merged onto. Using HEAD^1 avoids the
 *   stale `pull_request.base.sha` drift that pulls unrelated main commits into
 *   a PR's diff. Otherwise fall back to `git merge-base PR_BASE_SHA HEAD`, or
 *   PR_BASE_SHA itself if valid.
 * - merge_group: use `MERGE_GROUP_BASE_SHA` so the merge queue checks every
 *   workspace touched by the batch and its readers.
 * - push: use `PUSH_BEFORE_SHA` when it is a valid non-zero commit in the
 *   checkout.
 * - Anything else or missing/unreachable commit: return '' (fail closed -> full).
 */
export function resolveBaseSha(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    prBaseSha = process.env.PR_BASE_SHA ?? '',
    prHeadSha = process.env.PR_HEAD_SHA ?? '',
    mergeGroupBaseSha = process.env.MERGE_GROUP_BASE_SHA ?? '',
    pushBeforeSha = process.env.PUSH_BEFORE_SHA ?? '',
  } = {},
  git = runGit
) {
  if (eventName === 'pull_request') {
    const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).filter(Boolean);
    if (
      parents.length === 3 &&
      SHA_RE.test(prHeadSha) &&
      parents[2] === prHeadSha &&
      isValidCommit(parents[1], git)
    ) {
      return parents[1];
    }
    if (isValidCommit(prBaseSha, git)) {
      const mergeBase = git(['merge-base', prBaseSha, 'HEAD']);
      if (isValidCommit(mergeBase, git)) return mergeBase;
      return prBaseSha;
    }
    return '';
  }
  if (eventName === 'merge_group') {
    return isValidCommit(mergeGroupBaseSha, git) ? mergeGroupBaseSha : '';
  }
  if (eventName === 'push') {
    return isValidCommit(pushBeforeSha, git) ? pushBeforeSha : '';
  }
  return '';
}

if (import.meta.main) {
  process.stdout.write(resolveBaseSha());
}

#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA_RE = /^[0-9a-f]{40}$/;
const MERGE_TARGET_REF = 'refs/remotes/origin/merge-group-target';

function runGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 60_000,
    }).trim();
  } catch {
    return '';
  }
}

export function isValidCommit(sha, git = runGit) {
  if (!SHA_RE.test(sha) || sha === ZERO_SHA) return false;
  return git(['rev-parse', '--verify', `${sha}^{commit}`]) !== '';
}

function resolveMergeGroupBase(baseRef, eventBase, fetchFilter, git) {
  if (!baseRef.startsWith('refs/heads/')) return '';
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!isValidCommit(head, git)) return '';
  let target = '';
  for (let attempt = 0; attempt < 2 && target === ''; attempt++) {
    git([
      'fetch',
      '--quiet',
      '--no-tags',
      ...(fetchFilter ? [`--filter=${fetchFilter}`] : []),
      '--depth=50',
      'origin',
      head,
      `+${baseRef}:${MERGE_TARGET_REF}`,
    ]);
    target = git(['rev-parse', '--verify', `${MERGE_TARGET_REF}^{commit}`]);
  }
  const base = isValidCommit(target, git) ? git(['merge-base', target, head]) : '';
  const usable =
    isValidCommit(base, git) &&
    base !== head &&
    isValidCommit(eventBase, git) &&
    git(['merge-base', base, eventBase]) === base;
  console.error(
    `merge_group base: target=${target || '-'} event_base=${eventBase || '-'} cumulative_base=${usable ? base : '<full>'}`
  );
  return usable ? base : '';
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
 * - merge_group: the merge base of HEAD and the target branch tip
 *   (`MERGE_GROUP_BASE_REF`), after fetching both at depth 50 with
 *   `--filter=MERGE_GROUP_FETCH_FILTER` (default `blob:none`; an empty value
 *   omits the blob filter). This is cumulative over every queued entry since
 *   the target branch moved, and is never newer than `MERGE_GROUP_BASE_SHA`
 *   (the previous queue entry's group commit). An invalid target ref, a
 *   failed fetch, HEAD already on the target, or an event base that is not
 *   the candidate or a descendant of it fails closed to '' (full set).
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
    mergeGroupBaseRef = process.env.MERGE_GROUP_BASE_REF ?? '',
    mergeGroupFetchFilter = process.env.MERGE_GROUP_FETCH_FILTER ?? 'blob:none',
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
    return resolveMergeGroupBase(mergeGroupBaseRef, mergeGroupBaseSha, mergeGroupFetchFilter, git);
  }
  if (eventName === 'push') {
    return isValidCommit(pushBeforeSha, git) ? pushBeforeSha : '';
  }
  return '';
}

if (import.meta.main) {
  process.stdout.write(resolveBaseSha());
}

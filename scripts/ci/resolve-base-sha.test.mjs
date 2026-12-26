import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveBaseSha } from './resolve-base-sha.mjs';

const resolverScript = fileURLToPath(new URL('./resolve-base-sha.mjs', import.meta.url));

// Run the real CLI with only the resolver's own environment inputs (plus PATH
// so the child can exec git), so the env var names themselves are pinned.
function runResolverScript(cwd, env) {
  return execFileSync(process.execPath, [resolverScript], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);

function fakeGit(map) {
  return args => map[args.join(' ')] ?? '';
}

test('pull_request prefers HEAD^1 when HEAD is the PR merge commit', () => {
  const git = fakeGit({
    'rev-list --parents -n 1 HEAD': `${D} ${B} ${C}`,
    [`rev-parse --verify ${B}^{commit}`]: B,
    [`rev-parse --verify ${A}^{commit}`]: A,
  });
  assert.equal(resolveBaseSha({ eventName: 'pull_request', prBaseSha: A, prHeadSha: C }, git), B);
});

test('pull_request falls back to merge-base when HEAD is not a PR merge commit', () => {
  const git = fakeGit({
    'rev-list --parents -n 1 HEAD': `${C} ${A}`,
    [`rev-parse --verify ${B}^{commit}`]: B,
    [`merge-base ${B} HEAD`]: A,
    [`rev-parse --verify ${A}^{commit}`]: A,
  });
  assert.equal(resolveBaseSha({ eventName: 'pull_request', prBaseSha: B, prHeadSha: C }, git), A);
});

test('push uses pushBeforeSha and rejects all-zeros or missing commit', () => {
  const git = fakeGit({ [`rev-parse --verify ${A}^{commit}`]: A });
  assert.equal(resolveBaseSha({ eventName: 'push', pushBeforeSha: A }, git), A);
  assert.equal(resolveBaseSha({ eventName: 'push', pushBeforeSha: '0'.repeat(40) }, git), '');
  assert.equal(resolveBaseSha({ eventName: 'push', pushBeforeSha: B }, git), '');
});

function gitRaw(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
}

function gitValue(cwd, args) {
  return gitRaw(cwd, args).trim();
}

// A real bare origin over file://, with a depth-2 clone of the queue head, so
// the resolver has to fetch the target branch and object history like it does
// on a runner.
function createQueueClone(t, build) {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-base-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work);
  gitRaw(work, ['init', '--quiet']);
  gitRaw(work, ['config', 'user.email', 'fixture@example.invalid']);
  gitRaw(work, ['config', 'user.name', 'fixture']);
  const tree = gitRaw(work, ['hash-object', '-t', 'tree', '-w', '--stdin'], { input: '' }).trim();
  const commit = (message, ...parents) =>
    gitValue(work, [
      'commit-tree',
      tree,
      ...parents.flatMap(parent => ['-p', parent]),
      '-m',
      message,
    ]);
  const origin = join(dir, 'origin.git');
  gitRaw(dir, ['init', '--quiet', '--bare', origin]);
  gitRaw(origin, ['config', 'uploadpack.allowFilter', 'true']);
  gitRaw(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const fixture = build({ commit });
  for (const [branch, sha] of Object.entries(fixture.branches)) {
    gitRaw(work, ['push', '--quiet', origin, `${sha}:refs/heads/${branch}`]);
  }
  for (const [tag, sha] of Object.entries(fixture.tags ?? {})) {
    gitRaw(work, ['push', '--quiet', origin, `${sha}:refs/tags/${tag}`]);
  }
  const clone = join(dir, 'clone');
  gitRaw(dir, [
    'clone',
    '--quiet',
    '--depth=2',
    '--single-branch',
    '--branch',
    fixture.headBranch,
    `file://${origin}`,
    clone,
  ]);
  assert.equal(gitValue(clone, ['rev-parse', '--is-shallow-repository']), 'true');
  if (fixture.breakOrigin) {
    gitRaw(clone, ['remote', 'set-url', 'origin', `file://${join(dir, 'missing.git')}`]);
  }
  const git = args => {
    try {
      return gitRaw(clone, args).trim();
    } catch {
      return '';
    }
  };
  return { ...fixture, clone, git };
}

// A plain depth-50 clone (no blob filter) of a queue entry whose target branch
// rewrites one file in 60 commits, so old versions are blobs only old commits
// reach; a partial fetch leaves them missing.
function createRewriteHistoryClone(t) {
  const dir = mkdtempSync(join(tmpdir(), 'resolve-base-filter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  gitRaw(dir, ['init', '--quiet', '--bare', origin]);
  gitRaw(origin, ['config', 'uploadpack.allowFilter', 'true']);
  gitRaw(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const seed = join(dir, 'seed');
  mkdirSync(seed);
  gitRaw(seed, ['init', '--quiet', '--initial-branch=main']);
  gitRaw(seed, ['config', 'user.email', 'fixture@example.invalid']);
  gitRaw(seed, ['config', 'user.name', 'fixture']);
  for (let index = 1; index <= 60; index++) {
    writeFileSync(join(seed, 'data.txt'), `version ${index}\n`);
    gitRaw(seed, ['add', 'data.txt']);
    gitRaw(seed, ['commit', '--quiet', '--message', `main ${index}`]);
  }
  const main = gitValue(seed, ['rev-parse', 'HEAD']);
  gitRaw(seed, ['checkout', '--quiet', '-b', 'entry']);
  writeFileSync(join(seed, 'entry.txt'), 'entry\n');
  gitRaw(seed, ['add', 'entry.txt']);
  gitRaw(seed, ['commit', '--quiet', '--message', 'entry']);
  gitRaw(seed, ['push', '--quiet', origin, 'refs/heads/main', 'refs/heads/entry']);
  const work = join(dir, 'work');
  gitRaw(dir, ['clone', '--quiet', '--depth=50', '--branch', 'entry', `file://${origin}`, work]);
  return { dir, work, main };
}

function resolveMergeGroup(fixture, git = fixture.git) {
  const original = console.error;
  console.error = () => {};
  try {
    return resolveBaseSha(
      {
        eventName: 'merge_group',
        mergeGroupBaseSha: fixture.eventBase,
        mergeGroupBaseRef: fixture.baseRef,
      },
      git
    );
  } finally {
    console.error = original;
  }
}

// Entry 2 of a queue whose PR only edits a non-mobile file: the previous
// entry's group commit is the event base, but the cumulative diff starts at
// the unchanged target tip.
test('merge_group entry 2 with an unchanged target resolves to the target tip', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    return {
      branches: {
        main,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry1,
      baseRef: 'refs/heads/main',
      expected: main,
    };
  });
  assert.equal(resolveMergeGroup(fixture), fixture.expected);
});

test('merge_group target advanced to entry 1 resolves to entry 1', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    return {
      branches: {
        main: entry1,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry1,
      baseRef: 'refs/heads/main',
      expected: entry1,
    };
  });
  assert.equal(resolveMergeGroup(fixture), fixture.expected);
});

test('merge_group target moved off the chain resolves to the fork point', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    const direct = commit('direct push', main);
    return {
      branches: {
        main: direct,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry1,
      baseRef: 'refs/heads/main',
      expected: main,
    };
  });
  assert.equal(resolveMergeGroup(fixture), fixture.expected);
});

test('merge_group returns empty when HEAD is already on the target', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    const after = commit('target advanced past head', entry2);
    return {
      branches: {
        main: after,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry2,
      baseRef: 'refs/heads/main',
      expected: '',
    };
  });
  assert.equal(resolveMergeGroup(fixture), '');
});

test('merge_group returns empty when origin is unreachable and never falls back to the event base', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    return {
      branches: {
        main,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry1,
      baseRef: 'refs/heads/main',
      breakOrigin: true,
    };
  });
  assert.equal(resolveMergeGroup(fixture), '');
});

test('merge_group returns empty when the event base is older than the merge base', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', entry1);
    const entry2 = commit('entry 2', entry1, pr2);
    return {
      branches: {
        main: entry1,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: main,
      baseRef: 'refs/heads/main',
      expected: '',
    };
  });
  assert.equal(resolveMergeGroup(fixture), '');
});

test('merge_group resolves against a non-main target branch', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const root = commit('root');
    const release = commit('release tip', root);
    const main = commit('main advance', root);
    const pr = commit('pr', release);
    const entry = commit('entry', release, pr);
    return {
      branches: {
        main,
        release,
        'gh-readonly-queue/release/pr-1': entry,
      },
      headBranch: 'gh-readonly-queue/release/pr-1',
      eventBase: release,
      baseRef: 'refs/heads/release',
      expected: release,
    };
  });
  assert.equal(resolveMergeGroup(fixture), fixture.expected);
});

test('merge_group retries a failed fetch once', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    return {
      branches: {
        main,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry1,
      baseRef: 'refs/heads/main',
      expected: main,
    };
  });
  let fetches = 0;
  const git = args => {
    if (args[0] === 'fetch') {
      fetches++;
      if (fetches === 1) return '';
    }
    return fixture.git(args);
  };
  assert.equal(resolveMergeGroup(fixture, git), fixture.expected);
  assert.equal(fetches, 2);
});

test('merge_group stops after two failed fetches', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const entry = commit('entry', main);
    return {
      branches: {
        main,
        'gh-readonly-queue/main/pr-1': entry,
      },
      headBranch: 'gh-readonly-queue/main/pr-1',
      eventBase: main,
      baseRef: 'refs/heads/main',
      expected: '',
    };
  });
  let fetches = 0;
  const git = args => {
    if (args[0] === 'fetch') {
      fetches++;
      return '';
    }
    return fixture.git(args);
  };
  assert.equal(resolveMergeGroup(fixture, git), '');
  assert.equal(fetches, 2);
});

test('the resolver CLI reads its merge group base inputs from the environment', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    const pr2 = commit('pr 2', main);
    const entry2 = commit('entry 2', entry1, pr2);
    return {
      branches: {
        main,
        'gh-readonly-queue/main/pr-2': entry2,
      },
      headBranch: 'gh-readonly-queue/main/pr-2',
      eventBase: entry1,
      baseRef: 'refs/heads/main',
      expected: main,
    };
  });
  assert.equal(
    runResolverScript(fixture.clone, {
      GITHUB_EVENT_NAME: 'merge_group',
      MERGE_GROUP_BASE_SHA: fixture.eventBase,
      MERGE_GROUP_BASE_REF: fixture.baseRef,
    }),
    fixture.expected
  );
  assert.equal(
    gitRaw(fixture.clone, ['config', '--get', 'remote.origin.promisor']).trim(),
    'true',
    'the default fetch keeps the blob filter'
  );
});

test('merge_group can disable the fetch blob filter without leaving missing objects', t => {
  const fixture = createRewriteHistoryClone(t);
  assert.equal(
    runResolverScript(fixture.work, {
      GITHUB_EVENT_NAME: 'merge_group',
      MERGE_GROUP_BASE_SHA: fixture.main,
      MERGE_GROUP_BASE_REF: 'refs/heads/main',
      MERGE_GROUP_FETCH_FILTER: '',
    }),
    fixture.main
  );
  const config = args => {
    try {
      return gitRaw(fixture.work, args).trim();
    } catch {
      return '';
    }
  };
  assert.equal(config(['config', '--get', 'remote.origin.promisor']), '');
  const listing = gitRaw(fixture.work, ['rev-list', '--objects', '--missing=print', 'HEAD'], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  assert.equal(
    listing.split('\n').filter(line => line.startsWith('?')).length,
    0,
    'the unfiltered fetch must not leave reachable objects missing'
  );
  gitRaw(fixture.work, ['fetch', '--unshallow', '--no-tags', '--quiet']);
  const clone = spawnSync(
    'git',
    ['clone', '--quiet', `file://${fixture.work}`, join(fixture.dir, 'full')],
    { encoding: 'utf8' }
  );
  assert.equal(clone.status, 0, clone.stderr);
});

test('merge_group rejects a target ref that is not a branch', t => {
  const fixture = createQueueClone(t, ({ commit }) => {
    const main = commit('main tip');
    const pr1 = commit('pr 1', main);
    const entry1 = commit('entry 1', main, pr1);
    return {
      branches: {
        main,
        'gh-readonly-queue/main/pr-1': entry1,
      },
      tags: { v1: main },
      headBranch: 'gh-readonly-queue/main/pr-1',
      eventBase: entry1,
      baseRef: 'refs/tags/v1',
      expected: '',
    };
  });
  assert.equal(resolveMergeGroup(fixture), '');
});

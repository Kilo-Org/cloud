import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, before } from 'node:test';

import { attachTreeCacheHints } from './kwf-task-cache.mjs';

const EXPECTED_KEY_RE = /^t1:[0-9a-f]{64}$/;
const ANY_40_HEX = 'a'.repeat(40);

let repo;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeFile(dir, rel, body) {
  const target = join(dir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}

before(() => {
  const root = mkdtempSync(join(tmpdir(), 'kwf-task-cache-'));
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  writeFile(dir, 'packages/shared/src/index.ts', 'export const value = 1;\n');
  writeFile(dir, 'README.md', '# fixture\n');
  git(dir, ['init', '--quiet', '-b', 'main']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  git(dir, ['config', 'user.name', 'fixture']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '-m', 'base']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);

  writeFile(dir, 'packages/shared/src/index.ts', 'export const value = 2;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '-m', 'first change']);
  const firstSha = git(dir, ['rev-parse', 'HEAD']);
  const firstTree = git(dir, ['rev-parse', 'HEAD^{tree}']);

  git(dir, ['commit', '--quiet', '--allow-empty', '-m', 'same tree new commit']);
  const secondSha = git(dir, ['rev-parse', 'HEAD']);
  const secondTree = git(dir, ['rev-parse', 'HEAD^{tree}']);

  writeFile(dir, 'packages/shared/src/index.ts', 'export const value = 3;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '-m', 'second change']);
  const thirdSha = git(dir, ['rev-parse', 'HEAD']);
  const thirdTree = git(dir, ['rev-parse', 'HEAD^{tree}']);

  repo = {
    root,
    dir,
    baseSha,
    firstSha,
    firstTree,
    secondSha,
    secondTree,
    thirdSha,
    thirdTree,
  };
});

after(() => {
  if (repo) rmSync(repo.root, { recursive: true, force: true });
});

function makeTask(overrides = {}) {
  return {
    key: 'ci/typecheck/web',
    suite: 'ci',
    profile: 'normal',
    requires: [],
    obligations: ['typecheck/web'],
    input: { kind: 'typecheck-group', group: 'web', affected: { full: false, packages: [] } },
    ...overrides,
  };
}

function attachArgs(overrides = {}) {
  const tasks = overrides.tasks ?? [makeTask()];
  const originalObligationLanes =
    overrides.originalObligationLanes ??
    new Map(tasks.flatMap(task => (task.obligations ?? []).map(id => [id, 'normal'])));
  return {
    tasks,
    event: 'merge_group',
    testedSha: repo.firstSha,
    baseSha: repo.baseSha,
    policySha: repo.baseSha,
    repoDir: repo.dir,
    changedFiles: ['packages/shared/src/index.ts'],
    forceFull: false,
    policyChanged: false,
    originalObligationLanes,
    ...overrides,
  };
}

function argsForTask(task, overrides = {}) {
  return attachArgs({
    tasks: [task],
    originalObligationLanes: new Map((task.obligations ?? []).map(id => [id, 'normal'])),
    ...overrides,
  });
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function expectedHint(task, { treeSha = repo.firstTree, policySha = repo.baseSha } = {}) {
  const payload = canonicalJson([
    'kwf-tree-hint-v1',
    treeSha,
    policySha,
    process.platform,
    process.arch,
    process.versions.node,
    task.key,
    task.suite,
    task.profile,
    task.input,
  ]);
  return `t1:${createHash('sha256').update(payload).digest('hex')}`;
}

function eligibleCaseCatalog() {
  return [
    [
      'format-check',
      makeTask({
        key: 'ci/dedicated/format-check',
        obligations: ['dedicated/format-check'],
        input: { kind: 'format-check' },
      }),
    ],
    [
      'repo-guards',
      makeTask({
        key: 'ci/dedicated/repo-guards',
        obligations: ['dedicated/repo-guards'],
        input: { kind: 'repo-guards' },
      }),
    ],
    [
      'dependency-cycle-check',
      makeTask({
        key: 'ci/dedicated/dependency-cycle-check',
        obligations: ['dedicated/dependency-cycle-check'],
        input: { kind: 'dependency-cycle-check' },
      }),
    ],
    ['typecheck-group', makeTask()],
    [
      'lint-group',
      makeTask({
        key: 'ci/lint/packages',
        obligations: ['lint/packages'],
        input: { kind: 'lint-group', group: 'packages', affected: { full: false, packages: [] } },
      }),
    ],
    [
      'mobile-typecheck',
      makeTask({
        key: 'kilo-app-ci/mobile/mobile-typecheck',
        suite: 'kilo-app-ci',
        obligations: ['mobile/mobile-typecheck'],
        input: { kind: 'mobile-typecheck', trpcOnly: false },
      }),
    ],
    [
      'mobile-lint',
      makeTask({
        key: 'kilo-app-ci/mobile/mobile-lint',
        suite: 'kilo-app-ci',
        obligations: ['mobile/mobile-lint'],
        input: { kind: 'mobile-lint', probeBase: ANY_40_HEX },
      }),
    ],
    [
      'mobile-i18n-catalogs',
      makeTask({
        key: 'kilo-app-ci/mobile/i18n-catalogs',
        suite: 'kilo-app-ci',
        obligations: ['mobile/i18n-catalogs'],
        input: { kind: 'mobile-i18n-catalogs' },
      }),
    ],
    [
      'mobile-test-shard',
      makeTask({
        key: 'kilo-app-ci/mobile/mobile-test-1/24',
        suite: 'kilo-app-ci',
        obligations: ['mobile/mobile-test-1/24'],
        input: { kind: 'mobile-test-shard', shard: 1, total: 24 },
      }),
    ],
    [
      'workspace-packed-bin packed',
      makeTask({
        key: 'ci/workspace-tests/packed-01',
        obligations: ['workspace-tests/@kilocode/shared', 'workspace-tests/web-health-check'],
        input: {
          kind: 'workspace-packed-bin',
          bin: 1,
          members: [
            { name: '@kilocode/shared', dir: 'packages/shared', lane: 0 },
            { name: 'web-health-check', dir: 'services/web-health-check', lane: 1 },
          ],
        },
      }),
    ],
    [
      'workspace-packed-bin single',
      makeTask({
        key: 'ci/workspace-tests/web-health-check',
        obligations: ['workspace-tests/web-health-check'],
        input: {
          kind: 'workspace-packed-bin',
          bin: null,
          members: [{ name: 'web-health-check', dir: 'services/web-health-check' }],
        },
      }),
    ],
    [
      'test-scripts-shard',
      makeTask({
        key: 'ci/test-scripts/1/4',
        obligations: ['test-scripts/1/4'],
        input: { kind: 'test-scripts-shard', shard: 1, total: 4 },
      }),
    ],
    [
      'web-test-shard full normal',
      makeTask({
        key: 'ci/web-test/shard-1',
        obligations: ['web-test/shard-1'],
        input: { kind: 'web-test-shard', mode: 'full', shard: 1, shardTotal: 96 },
      }),
    ],
    [
      'web-test-shard full postgres',
      makeTask({
        key: 'ci/web-test/shard-96',
        profile: 'postgres',
        obligations: ['web-test/shard-96'],
        input: { kind: 'web-test-shard', mode: 'full', shard: 96, shardTotal: 96 },
      }),
    ],
    [
      'cloud-agent-row workers',
      makeTask({
        key: 'ci/cloud-agent-next/workers-1',
        obligations: ['cloud-agent-next/workers-1'],
        input: {
          kind: 'cloud-agent-row',
          row: 'workers-1',
          targetedFiles: [],
          targetedFromTestOnly: false,
        },
      }),
    ],
    [
      'cloud-agent-row packed wrapper',
      makeTask({
        key: 'ci/cloud-agent-next/wrapper-other-3',
        obligations: ['cloud-agent-next/wrapper-other-3', 'cloud-agent-next/wrapper-other-6'],
        input: {
          kind: 'cloud-agent-row',
          row: 'wrapper-other-3+wrapper-other-6',
          targetedFiles: [],
          targetedFromTestOnly: false,
        },
      }),
    ],
  ];
}

test('merge_group and push emit exact-tree hints for the allowlisted kinds', () => {
  const treeSha = git(repo.dir, ['rev-parse', `${repo.firstSha}^{tree}`]);
  assert.equal(treeSha, repo.firstTree);
  for (const event of ['merge_group', 'push']) {
    for (const [label, task] of eligibleCaseCatalog()) {
      const tasks = [task];
      const returned = attachTreeCacheHints(
        attachArgs({
          tasks,
          event,
          originalObligationLanes: new Map(
            task.obligations.map(obligation => [
              obligation,
              task.profile === 'postgres' ? 'postgres' : 'normal',
            ])
          ),
        })
      );
      assert.equal(returned, tasks, `${label}: returns the task list`);
      assert.match(task.cacheKey, EXPECTED_KEY_RE, `${event} ${label} emits t1 key`);
      assert.equal(
        task.cacheKey,
        expectedHint(task, { treeSha }),
        `${event} ${label} matches canonical hint payload`
      );
      assert.equal(
        Object.keys(task).filter(key => key === 'cacheKey').length,
        1,
        `${event} ${label} attaches a single cacheKey`
      );
    }
  }
});

test('postgres web-test-shard full hints key off the postgres profile and lane', () => {
  const build = () =>
    makeTask({
      key: 'ci/web-test/shard-64',
      profile: 'postgres',
      obligations: ['web-test/shard-64'],
      input: { kind: 'web-test-shard', mode: 'full', shard: 64, shardTotal: 96 },
    });
  for (const event of ['merge_group', 'push']) {
    const task = build();
    attachTreeCacheHints(
      attachArgs({
        tasks: [task],
        event,
        originalObligationLanes: new Map([['web-test/shard-64', 'postgres']]),
      })
    );
    assert.match(task.cacheKey, EXPECTED_KEY_RE, `${event} postgres web shard emits t1 key`);
    assert.equal(task.cacheKey, expectedHint(task), `${event} postgres hint payload matches`);
  }
  const pureShard = makeTask({
    key: 'ci/web-test/shard-1',
    obligations: ['web-test/shard-1'],
    input: { kind: 'web-test-shard', mode: 'full', shard: 1, shardTotal: 96 },
  });
  attachTreeCacheHints(
    attachArgs({
      tasks: [pureShard],
      originalObligationLanes: new Map([['web-test/shard-1', 'postgres']]),
    })
  );
  assert.match(
    pureShard.cacheKey,
    EXPECTED_KEY_RE,
    'normal-profile web shard accepts the raw postgres obligation lane'
  );
  const missingLane = build();
  attachTreeCacheHints(
    attachArgs({
      tasks: [missingLane],
      originalObligationLanes: new Map(),
    })
  );
  assert.equal(Object.hasOwn(missingLane, 'cacheKey'), false, 'missing original lane fails closed');
  const pullRequest = build();
  attachTreeCacheHints(
    attachArgs({
      tasks: [pullRequest],
      event: 'pull_request',
      originalObligationLanes: new Map([['web-test/shard-64', 'postgres']]),
    })
  );
  assert.equal(
    Object.hasOwn(pullRequest, 'cacheKey'),
    false,
    'pull_request postgres web shard emits no cacheKey'
  );
});

test('hints are deterministic and canonicalize task.input property order', () => {
  const first = makeTask();
  const second = makeTask({
    input: {
      affected: { packages: [], full: false },
      group: 'web',
      kind: 'typecheck-group',
    },
  });
  attachTreeCacheHints(argsForTask(first));
  attachTreeCacheHints(argsForTask(second));
  assert.match(first.cacheKey, EXPECTED_KEY_RE);
  assert.equal(second.cacheKey, first.cacheKey);
  assert.equal(first.cacheKey, expectedHint(first));
});

test('pull_request and unsupported events never emit hints', () => {
  for (const event of ['pull_request', undefined, '', 'workflow_dispatch', 'schedule']) {
    for (const [label, task] of eligibleCaseCatalog()) {
      const tasks = [task];
      attachTreeCacheHints(
        attachArgs({
          tasks,
          event,
          originalObligationLanes: new Map(
            task.obligations.map(obligation => [
              obligation,
              task.profile === 'postgres' ? 'postgres' : 'normal',
            ])
          ),
        })
      );
      assert.equal(
        Object.hasOwn(task, 'cacheKey'),
        false,
        `${String(event)} ${label} omits cacheKey`
      );
    }
  }
});

test('run-level gates fail closed without touching tasks', () => {
  const scenarios = [
    ['forceFull true', { forceFull: true }],
    ['forceFull non-boolean', { forceFull: 'true' }],
    ['policyChanged true', { policyChanged: true }],
    ['policyChanged non-boolean', { policyChanged: 'false' }],
    ['sensitive auth path', { changedFiles: ['packages/shared/src/auth.ts'] }],
    ['sensitive sts path', { changedFiles: ['services/sts/src/index.ts'] }],
    ['sensitive token path', { changedFiles: ['packages/foo/src/session-token.ts'] }],
    ['github workflow path', { changedFiles: ['.github/workflows/ci.yml'] }],
    ['github root path', { changedFiles: ['.github'] }],
    ['scripts/ci path', { changedFiles: ['scripts/ci/kwf-plan.mjs'] }],
    ['scripts path sensitive', { changedFiles: ['scripts/typecheck-all.sh'] }],
    ['mixed clean and sensitive paths', { changedFiles: ['README.md', '.github/actions/x.yml'] }],
    ['baseSha null', { baseSha: null }],
    ['baseSha undefined', { baseSha: undefined }],
    ['baseSha malformed', { baseSha: 'not-a-sha' }],
    ['baseSha zero', { baseSha: '0'.repeat(40) }],
    ['baseSha missing commit', { baseSha: 'b'.repeat(40) }],
    ['testedSha undefined', { testedSha: undefined }],
    ['testedSha malformed', { testedSha: 'not-a-sha' }],
    ['testedSha zero', { testedSha: '0'.repeat(40) }],
    ['testedSha missing commit', { testedSha: 'f'.repeat(40) }],
    ['policySha undefined', { policySha: undefined }],
    ['policySha malformed', { policySha: 'a'.repeat(39) }],
    ['policySha uppercase', { policySha: 'A'.repeat(40) }],
    ['policySha zero', { policySha: '0'.repeat(40) }],
    ['repoDir empty', { repoDir: '' }],
    ['repoDir missing', { repoDir: join(repo.root, 'does-not-exist') }],
    ['changedFiles undefined', { changedFiles: undefined }],
    ['changedFiles empty', { changedFiles: [] }],
    ['changedFiles not array', { changedFiles: 'packages/shared/src/index.ts' }],
    ['changedFiles absolute path', { changedFiles: ['/packages/shared/src/index.ts'] }],
    ['changedFiles parent path', { changedFiles: ['packages/../shared/index.ts'] }],
    ['changedFiles backslash path', { changedFiles: ['packages\\shared\\index.ts'] }],
    ['original lanes missing', { originalObligationLanes: undefined }],
    ['original lanes string', { originalObligationLanes: 'normal' }],
  ];
  for (const [label, overrides] of scenarios) {
    const task = makeTask();
    const args = argsForTask(task, overrides);
    attachTreeCacheHints(args);
    assert.equal(Object.hasOwn(task, 'cacheKey'), false, `${label} emits no cacheKey`);
  }
});

test('every forbidden security tree prefix fails closed', () => {
  const prefixes = [
    '.github',
    'scripts/ci',
    'config/env',
    'packages/db/src/migrations',
    'packages/encryption',
    'packages/scim-contracts',
    'packages/secrets-client',
    'packages/service-token-client',
    'packages/uts-contracts',
    'packages/worker-uts-auth',
    'packages/ai-gateway-secure-proxy-contracts',
    'packages/github-egress-client',
    'packages/verify',
    'apps/ai-gateway',
    'apps/ai-gateway-secure-proxy',
    'services/audit-relay',
    'services/git-token-service',
    'services/github-app-relay',
    'services/github-egress',
    'services/sandbox-egress',
    'services/internal-read-proxy',
    'services/scim-sync',
    'services/security-auto-analysis',
    'services/security-sync',
    'services/sts',
    'services/uts',
    'services/uts-feed',
  ];
  for (const prefix of prefixes) {
    const file = prefix === '.github' ? '.github/workflows/ci.yml' : `${prefix}/src/index.ts`;
    const task = makeTask();
    attachTreeCacheHints(argsForTask(task, { changedFiles: [file] }));
    assert.equal(Object.hasOwn(task, 'cacheKey'), false, `${prefix} change emits no cacheKey`);
  }
  const control = makeTask();
  attachTreeCacheHints(argsForTask(control, { changedFiles: ['packages/shared/src/index.ts'] }));
  assert.match(control.cacheKey, EXPECTED_KEY_RE, 'non-forbidden change still emits a hint');
});

test('event-dependent typecheck groups and unknown lint groups emit no hints', () => {
  const trpcTask = makeTask({
    input: { kind: 'typecheck-group', group: 'trpc', affected: { full: false, packages: [] } },
  });
  attachTreeCacheHints(argsForTask(trpcTask));
  assert.equal(Object.hasOwn(trpcTask, 'cacheKey'), false, 'typecheck trpc emits no cacheKey');

  for (const input of [
    { kind: 'typecheck-group', group: 'unknown', affected: { full: false, packages: [] } },
    { kind: 'typecheck-group', group: 'packages-5', affected: { full: false, packages: [] } },
    { kind: 'lint-group', group: 'unknown', affected: { full: false, packages: [] } },
    { kind: 'lint-group', group: 'web-3', affected: { full: false, packages: [] } },
  ]) {
    const task = makeTask({ input });
    attachTreeCacheHints(argsForTask(task));
    assert.equal(
      Object.hasOwn(task, 'cacheKey'),
      false,
      `${input.kind} ${input.group} emits no cacheKey`
    );
  }
});

test('task eligibility fails closed for profiles, lanes, and dependencies', () => {
  for (const profile of ['postgres', 'isolated', 'hosted', 'unknown', undefined]) {
    const task = makeTask({ profile });
    attachTreeCacheHints(argsForTask(task));
    assert.equal(
      Object.hasOwn(task, 'cacheKey'),
      false,
      `profile ${String(profile)} emits no cacheKey`
    );
  }
  const cloudAgentFast = makeTask({
    key: 'ci/cloud-agent-next/workers-1',
    profile: 'fast',
    obligations: ['cloud-agent-next/workers-1'],
    input: {
      kind: 'cloud-agent-row',
      row: 'workers-1',
      targetedFiles: [],
      targetedFromTestOnly: false,
    },
  });
  attachTreeCacheHints(argsForTask(cloudAgentFast));
  assert.equal(
    Object.hasOwn(cloudAgentFast, 'cacheKey'),
    false,
    'cloud-agent-row fast profile emits no cacheKey'
  );
  assert.equal(
    cloudAgentFast.cacheKey,
    undefined,
    'cloud-agent-row fast profile returns undefined'
  );
  for (const lane of ['postgres', 'isolated', 'hosted', 'unknown', undefined]) {
    const task = makeTask();
    attachTreeCacheHints(
      attachArgs({ tasks: [task], originalObligationLanes: new Map([['typecheck/web', lane]]) })
    );
    assert.equal(
      Object.hasOwn(task, 'cacheKey'),
      false,
      `original lane ${String(lane)} emits no cacheKey`
    );
  }
  const laneMissing = makeTask();
  attachTreeCacheHints(
    attachArgs({
      tasks: [laneMissing],
      originalObligationLanes: new Map([['lint/other', 'normal']]),
    })
  );
  assert.equal(Object.hasOwn(laneMissing, 'cacheKey'), false, 'missing original lane fails closed');

  for (const [label, originalObligationLanes] of [
    ['plain object', { 'typecheck/web': 'fast' }],
    ['array', ['fast']],
  ]) {
    const task = makeTask({ profile: 'fast' });
    attachTreeCacheHints(attachArgs({ tasks: [task], originalObligationLanes }));
    assert.match(task.cacheKey, EXPECTED_KEY_RE, `${label} original lanes are accepted`);
  }

  const requiring = makeTask({
    key: 'ci/typecheck/requiring',
    requires: ['ci/typecheck/web'],
  });
  const required = makeTask();
  attachTreeCacheHints(
    attachArgs({
      tasks: [required, requiring],
      originalObligationLanes: new Map([
        ['typecheck/web', 'normal'],
        ['typecheck/web', 'normal'],
      ]),
    })
  );
  assert.equal(Object.hasOwn(required, 'cacheKey'), false, 'required task emits no cacheKey');
  assert.equal(Object.hasOwn(requiring, 'cacheKey'), false, 'requiring task emits no cacheKey');
});

test('disallowed task kinds and malformed inputs emit no hints', () => {
  const disallowed = [
    [
      'web-test-shard related',
      'ci',
      {
        kind: 'web-test-shard',
        mode: 'related',
        files: ['apps/web/src/a.test.ts'],
        shard: 1,
        shardTotal: 2,
      },
    ],
    ['uts-postgres', 'ci', { kind: 'uts-postgres', suite: 'identity-store-1' }],
    ['test-scripts-db', 'ci', { kind: 'test-scripts-db', suite: 'container-usage' }],
    ['test-scripts-db-shard', 'ci', { kind: 'test-scripts-db-shard', suite: 'container-usage' }],
    [
      'cloud-agent-row invalid row',
      'ci',
      { kind: 'cloud-agent-row', row: 'a', targetedFiles: [], targetedFromTestOnly: false },
    ],
    ['build', 'ci', { kind: 'web-build' }],
    ['build alias', 'ci', { kind: 'build' }],
    ['catalog-pr', 'kilo-mcp-catalog', { kind: 'catalog-pr', catalog: true, tooling: false }],
    ['catalog tooling', 'ci', { kind: 'catalog-tooling', catalog: false, tooling: true }],
    ['extension-e2e-shard', 'extension-ci', { kind: 'extension-e2e-shard', shard: 1, total: 4 }],
    ['extension-verify', 'extension-ci', { kind: 'extension-verify' }],
    ['harness-sdk', 'ci', { kind: 'harness-sdk' }],
    ['mobile-i18n-leftover', 'kilo-app-ci', { kind: 'mobile-i18n-leftover' }],
    ['mobile-check-unused', 'kilo-app-ci', { kind: 'mobile-check-unused' }],
    ['ci-wiring-shard', 'ci', { kind: 'ci-wiring-shard', shard: 1, total: 2 }],
    [
      'session-sync-postgres',
      'ci',
      { kind: 'session-sync-postgres', sessionSync: true, autoRoutingPostgres: false },
    ],
  ];
  for (const [label, suite, input] of disallowed) {
    const task = makeTask({
      key: `ci/disallowed/${label.replaceAll(' ', '-')}`,
      suite,
      obligations: [`disallowed/${label}`],
      input,
    });
    attachTreeCacheHints(argsForTask(task));
    assert.equal(Object.hasOwn(task, 'cacheKey'), false, `${label} emits no cacheKey`);
  }

  const malformedInputs = [
    [
      'format-check extra key',
      'ci',
      { kind: 'format-check', extra: true },
      'ci/dedicated/format-check',
    ],
    [
      'dependency-cycle-check extra key',
      'ci',
      { kind: 'dependency-cycle-check', extra: true },
      'ci/dedicated/dependency-cycle-check',
    ],
    [
      'mobile-i18n-catalogs extra key',
      'kilo-app-ci',
      { kind: 'mobile-i18n-catalogs', locale: 'en' },
      'kilo-app-ci/mobile/i18n-catalogs',
    ],
    [
      'mobile-lint bad probeBase',
      'kilo-app-ci',
      { kind: 'mobile-lint', probeBase: 'short' },
      'kilo-app-ci/mobile/mobile-lint',
    ],
    [
      'mobile-typecheck bad trpcOnly',
      'kilo-app-ci',
      { kind: 'mobile-typecheck', trpcOnly: 'yes' },
      'kilo-app-ci/mobile/mobile-typecheck',
    ],
    [
      'mobile-test-shard zero shard',
      'kilo-app-ci',
      { kind: 'mobile-test-shard', shard: 0, total: 24 },
      'kilo-app-ci/mobile/mobile-test-1/24',
    ],
    [
      'mobile-test-shard shard past total',
      'kilo-app-ci',
      { kind: 'mobile-test-shard', shard: 25, total: 24 },
      'kilo-app-ci/mobile/mobile-test-1/24',
    ],
    [
      'test-scripts-shard inverted range',
      'ci',
      { kind: 'test-scripts-shard', shard: 5, total: 4 },
      'ci/test-scripts/1/4',
    ],
    [
      'web-test-shard full wrong total',
      'ci',
      { kind: 'web-test-shard', mode: 'full', shard: 1, shardTotal: 2 },
      'ci/web-test/shard-1',
    ],
    [
      'web-test-shard full shard past total',
      'ci',
      { kind: 'web-test-shard', mode: 'full', shard: 97, shardTotal: 96 },
      'ci/web-test/shard-97',
    ],
    [
      'web-test-shard full zero shard',
      'ci',
      { kind: 'web-test-shard', mode: 'full', shard: 0, shardTotal: 96 },
      'ci/web-test/shard-1',
    ],
    [
      'web-test-shard full extra key',
      'ci',
      {
        kind: 'web-test-shard',
        mode: 'full',
        shard: 1,
        shardTotal: 96,
        files: ['apps/web/src/a.test.ts'],
      },
      'ci/web-test/shard-1',
    ],
    [
      'web-test-shard related',
      'ci',
      {
        kind: 'web-test-shard',
        mode: 'related',
        files: ['apps/web/src/a.test.ts'],
        shard: 1,
        shardTotal: 1,
      },
      'ci/web-test/related-shard-1/1',
    ],
    [
      'cloud-agent-row postgres part',
      'ci',
      { kind: 'cloud-agent-row', row: 'other-pg-1', targetedFiles: [] },
      'ci/cloud-agent-next/other-pg-1',
    ],
    [
      'cloud-agent-row network other part',
      'ci',
      { kind: 'cloud-agent-row', row: 'other', targetedFiles: [] },
      'ci/cloud-agent-next/other',
    ],
    [
      'cloud-agent-row targeted part',
      'ci',
      { kind: 'cloud-agent-row', row: 'unit-targeted', targetedFiles: [] },
      'ci/cloud-agent-next/unit-targeted',
    ],
    [
      'cloud-agent-row targeted files',
      'ci',
      {
        kind: 'cloud-agent-row',
        row: 'unit-1',
        targetedFiles: ['services/cloud-agent-next/src/unit/example.test.ts'],
      },
      'ci/cloud-agent-next/unit-1',
    ],
    [
      'cloud-agent-row targeted from test only',
      'ci',
      { kind: 'cloud-agent-row', row: 'unit-1', targetedFromTestOnly: true },
      'ci/cloud-agent-next/unit-1',
    ],
    [
      'cloud-agent-row extra key',
      'ci',
      {
        kind: 'cloud-agent-row',
        row: 'unit-1',
        targetedFiles: [],
        targetedFromTestOnly: false,
        lanes: true,
      },
      'ci/cloud-agent-next/unit-1',
    ],
    [
      'cloud-agent-row malformed targeted files',
      'ci',
      { kind: 'cloud-agent-row', row: 'unit-1', targetedFiles: 'x' },
      'ci/cloud-agent-next/unit-1',
    ],
    [
      'typecheck-group empty group',
      'ci',
      { kind: 'typecheck-group', group: '', affected: {} },
      'ci/typecheck/web',
    ],
    [
      'lint-group missing affected',
      'ci',
      { kind: 'lint-group', group: 'packages' },
      'ci/lint/packages',
    ],
  ];
  for (const [label, suite, input, key] of malformedInputs) {
    const task = makeTask({ key, suite, obligations: [`obligation/${label}`], input });
    attachTreeCacheHints(argsForTask(task));
    assert.equal(Object.hasOwn(task, 'cacheKey'), false, `${label} emits no cacheKey`);
  }

  const wrongSuite = makeTask({
    key: 'kilo-app-ci/mobile/mobile-test-1/24',
    suite: 'ci',
    obligations: ['mobile/mobile-test-1/24'],
    input: { kind: 'mobile-test-shard', shard: 1, total: 24 },
  });
  attachTreeCacheHints(argsForTask(wrongSuite));
  assert.equal(Object.hasOwn(wrongSuite, 'cacheKey'), false, 'suite mismatch fails closed');
});

test('workspace-packed-bin eligibility rejects non-deterministic members', () => {
  const packedTask = members =>
    makeTask({
      key: 'ci/workspace-tests/packed-01',
      obligations: ['workspace-tests/@kilocode/shared'],
      input: { kind: 'workspace-packed-bin', bin: 1, members },
    });
  const cases = [
    ['kilo-extension member', [{ name: 'kilo-extension', dir: 'apps/extension' }]],
    ['cloudflare-uts member', [{ name: 'cloudflare-uts', dir: 'services/uts' }]],
    [
      'cloudflare-session-ingest member',
      [{ name: 'cloudflare-session-ingest', dir: 'services/session-ingest' }],
    ],
    ['kilo-extension directory only', [{ name: '@kilocode/shared', dir: 'apps/extension' }]],
    [
      'session ingest directory only',
      [{ name: '@kilocode/shared', dir: 'services/session-ingest' }],
    ],
    ['postgres member', [{ name: '@kilocode/db', dir: 'packages/db' }]],
    ['docker member', [{ name: 'docker-runner', dir: 'services/docker-runner' }]],
    ['network member', [{ name: 'network-service', dir: 'services/network-service' }]],
    [
      'heartbeatResponsible member',
      [{ name: 'web-health-check', dir: 'services/web-health-check', heartbeatResponsible: true }],
    ],
    ['suite member', [{ name: '@kilocode/shared', dir: 'packages/shared', suite: 'shard-1' }]],
    ['malformed member name', [{ name: '-bad', dir: 'packages/shared' }]],
    ['absolute member dir', [{ name: '@kilocode/shared', dir: '/packages/shared' }]],
    ['parent member dir', [{ name: '@kilocode/shared', dir: 'packages/../shared' }]],
    ['invalid lane', [{ name: '@kilocode/shared', dir: 'packages/shared', lane: 2 }]],
    ['unexpected member key', [{ name: '@kilocode/shared', dir: 'packages/shared', extra: true }]],
    ['forbidden audit relay', [{ name: 'cloudflare-audit-relay', dir: 'services/audit-relay' }]],
    ['worker utils sensitive', [{ name: '@kilocode/worker-utils', dir: 'packages/worker-utils' }]],
  ];
  for (const [label, members] of cases) {
    const task = packedTask(members);
    attachTreeCacheHints(argsForTask(task));
    assert.equal(Object.hasOwn(task, 'cacheKey'), false, `${label} emits no cacheKey`);
  }
  const topLevelHeartbeat = makeTask({
    key: 'ci/workspace-tests/packed-01',
    obligations: ['workspace-tests/@kilocode/shared'],
    input: {
      kind: 'workspace-packed-bin',
      bin: 1,
      heartbeatResponsible: true,
      members: [{ name: '@kilocode/shared', dir: 'packages/shared' }],
    },
  });
  attachTreeCacheHints(argsForTask(topLevelHeartbeat));
  assert.equal(
    Object.hasOwn(topLevelHeartbeat, 'cacheKey'),
    false,
    'task.input.heartbeatResponsible emits no cacheKey'
  );
  for (const [label, input] of [
    ['empty members', { kind: 'workspace-packed-bin', bin: 1, members: [] }],
    [
      'null bin with packed members',
      {
        kind: 'workspace-packed-bin',
        bin: null,
        members: [
          { name: '@kilocode/shared', dir: 'packages/shared' },
          { name: 'web-health-check', dir: 'services/web-health-check' },
        ],
      },
    ],
    [
      'too many members',
      {
        kind: 'workspace-packed-bin',
        bin: 1,
        members: Array.from({ length: 10 }, (_, index) => ({
          name: `pkg-${index}`,
          dir: `packages/pkg-${index}`,
        })),
      },
    ],
  ]) {
    const task = makeTask({
      key: 'ci/workspace-tests/packed-01',
      obligations: ['workspace-tests/@kilocode/shared'],
      input,
    });
    attachTreeCacheHints(argsForTask(task));
    assert.equal(Object.hasOwn(task, 'cacheKey'), false, `${label} emits no cacheKey`);
  }
});

test('hints key off the tree and policy, not the commit sha or clean changed files', () => {
  const first = makeTask();
  const second = makeTask();
  const third = makeTask();
  attachTreeCacheHints(argsForTask(first, { testedSha: repo.firstSha }));
  attachTreeCacheHints(argsForTask(second, { testedSha: repo.secondSha }));
  attachTreeCacheHints(argsForTask(third, { testedSha: repo.thirdSha }));
  assert.equal(repo.firstTree, repo.secondTree);
  assert.notEqual(repo.firstTree, repo.thirdTree);
  assert.equal(second.cacheKey, first.cacheKey, 'same tree different commit sha keeps hint');
  assert.notEqual(third.cacheKey, first.cacheKey, 'different tree changes hint');

  const otherPolicy = makeTask();
  attachTreeCacheHints(argsForTask(otherPolicy, { policySha: 'c'.repeat(40) }));
  assert.notEqual(otherPolicy.cacheKey, first.cacheKey, 'policySha changes hint');

  const otherFiles = makeTask();
  attachTreeCacheHints(
    argsForTask(otherFiles, { changedFiles: ['README.md', 'apps/web/src/main.ts'] })
  );
  assert.equal(otherFiles.cacheKey, first.cacheKey, 'clean changed files are omitted from hint');

  for (const [label, overrides] of [
    ['task key', { key: 'ci/typecheck/storybook' }],
    ['task profile', { profile: 'fast' }],
    [
      'task input',
      {
        input: {
          kind: 'typecheck-group',
          group: 'storybook',
          affected: { full: false, packages: [] },
        },
      },
    ],
  ]) {
    const base = makeTask();
    const changed = makeTask(overrides);
    attachTreeCacheHints(argsForTask(base));
    attachTreeCacheHints(argsForTask(changed));
    assert.notEqual(changed.cacheKey, base.cacheKey, `${label} changes hint`);
  }
});

test('a mixed task list only attaches cacheKey to eligible tasks', () => {
  const eligible = makeTask();
  const ineligible = makeTask({
    key: 'ci/web-test/related-shard-1/2',
    profile: 'postgres',
    obligations: ['web-test/related-shard-1/2'],
    input: {
      kind: 'web-test-shard',
      mode: 'related',
      files: ['apps/web/src/a.test.ts'],
      shard: 1,
      shardTotal: 2,
    },
  });
  const agentPostgres = makeTask({
    key: 'ci/cloud-agent-next/other-pg-1',
    profile: 'postgres',
    obligations: ['cloud-agent-next/other-pg-1'],
    input: {
      kind: 'cloud-agent-row',
      row: 'other-pg-1',
      targetedFiles: [],
      targetedFromTestOnly: false,
    },
  });
  attachTreeCacheHints(
    attachArgs({
      tasks: [eligible, ineligible, agentPostgres],
      originalObligationLanes: new Map([
        ['typecheck/web', 'normal'],
        ['web-test/related-shard-1/2', 'postgres'],
        ['cloud-agent-next/other-pg-1', 'postgres'],
      ]),
    })
  );
  assert.match(eligible.cacheKey, EXPECTED_KEY_RE);
  assert.equal(Object.hasOwn(ineligible, 'cacheKey'), false);
  assert.equal(ineligible.cacheKey, undefined);
  assert.equal(Object.hasOwn(agentPostgres, 'cacheKey'), false);
  assert.equal(agentPostgres.cacheKey, undefined);
});

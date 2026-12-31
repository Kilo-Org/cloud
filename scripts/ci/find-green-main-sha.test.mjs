import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHECK_RUNS_JQ,
  KWF_PUBLISHER_APP_ID,
  WORKFLOW_RUNS_JQ,
  findLatestGreenMainSha,
  hasTrustedNativeCheckSuccess,
  parseArgs,
} from './find-green-main-sha.mjs';

const REPO = 'Kilo-Org/cloud';
const sha = n => n.toString(16).padStart(40, '0');

const legacyRun = (headSha, overrides = {}) => ({
  head_sha: headSha,
  head_branch: 'main',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

const checkRun = (overrides = {}) => ({
  name: 'kwf/ci',
  status: 'completed',
  conclusion: 'success',
  app: { id: KWF_PUBLISHER_APP_ID },
  ...overrides,
});

function fakeGh({ workflowRuns = [], checkRunsBySha = {} } = {}) {
  const calls = [];
  const ghApi = path => {
    calls.push(path);
    if (path.includes('/actions/workflows/')) {
      const page = Number(/page=(\d+)/.exec(path)?.[1] ?? '1');
      const runs = typeof workflowRuns === 'function' ? workflowRuns(page) : workflowRuns;
      return { total_count: runs.length, workflow_runs: runs };
    }
    const match = /\/commits\/([0-9a-f]{40})\/check-runs\?/.exec(path);
    if (!match) throw new Error(`unexpected gh path: ${path}`);
    const runs =
      typeof checkRunsBySha === 'function'
        ? checkRunsBySha(match[1])
        : (checkRunsBySha[match[1]] ?? []);
    return { total_count: runs.length, check_runs: runs };
  };
  ghApi.calls = calls;
  return ghApi;
}

const noGit = {
  isAncestor: () => {
    throw new Error('isAncestor must not be called');
  },
  listCommits: () => {
    throw new Error('listCommits must not be called');
  },
};

test('accepts the newest main commit with a trusted kwf/ci Check Run', () => {
  const newest = sha(3);
  const middle = sha(2);
  const legacy = sha(1);
  const ghApi = fakeGh({
    workflowRuns: [legacyRun(legacy)],
    checkRunsBySha: { [newest]: [checkRun()] },
  });
  const commits = [];
  const result = findLatestGreenMainSha(
    { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', checkName: 'kwf/ci' },
    {
      ghApi,
      isAncestor: () => true,
      listCommits: (ref, maxCommits) => {
        commits.push([ref, maxCommits]);
        return [newest, middle, legacy];
      },
    }
  );
  assert.equal(result, newest);
  assert.deepEqual(commits, [['HEAD', 40]]);
  assert.match(
    ghApi.calls[0],
    /^repos\/Kilo-Org\/cloud\/actions\/workflows\/ci\.yml\/runs\?per_page=100&page=1$/
  );
  assert.equal(
    ghApi.calls[1],
    `repos/${REPO}/commits/${newest}/check-runs?check_name=kwf%2Fci&per_page=100`
  );
  assert.equal(ghApi.calls.length, 2);
});

test('rejects forged kwf/ci Check Runs from a foreign app id', () => {
  const newer = sha(3);
  const legacy = sha(1);
  for (const app of [{ id: 15368 }, { id: 999999 }, { id: '6230287' }, undefined]) {
    const ghApi = fakeGh({
      workflowRuns: [legacyRun(legacy)],
      checkRunsBySha: { [newer]: [checkRun({ app })] },
    });
    const result = findLatestGreenMainSha(
      { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', checkName: 'kwf/ci' },
      { ghApi, isAncestor: () => true, listCommits: () => [newer, legacy] }
    );
    assert.equal(result, legacy, `foreign app ${JSON.stringify(app)} must not validate the commit`);

    const emptyLegacy = fakeGh({
      workflowRuns: [],
      checkRunsBySha: { [newer]: [checkRun({ app })] },
    });
    assert.equal(
      findLatestGreenMainSha(
        { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', checkName: 'kwf/ci' },
        { ghApi: emptyLegacy, isAncestor: () => true, listCommits: () => [newer] }
      ),
      '',
      `foreign app ${JSON.stringify(app)} must not select a commit`
    );
  }
});

test('rejects Check Runs that are not completed successful kwf/ci runs', () => {
  const newer = sha(3);
  const legacy = sha(1);
  const rejected = [
    { status: 'in_progress', conclusion: null },
    { status: 'queued', conclusion: null },
    { status: 'completed', conclusion: 'failure' },
    { status: 'completed', conclusion: 'neutral' },
    { status: 'completed', conclusion: 'skipped' },
    { status: 'completed', conclusion: 'cancelled' },
    { status: 'completed', conclusion: 'action_required' },
    { name: 'kwf/other' },
  ];
  for (const overrides of rejected) {
    const ghApi = fakeGh({
      workflowRuns: [legacyRun(legacy)],
      checkRunsBySha: { [newer]: [checkRun(overrides)] },
    });
    const result = findLatestGreenMainSha(
      { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', checkName: 'kwf/ci' },
      { ghApi, isAncestor: () => true, listCommits: () => [newer, legacy] }
    );
    assert.equal(result, legacy, `${JSON.stringify(overrides)} must not validate the commit`);
  }
});

test('falls back cleanly to the latest green legacy ci.yml push run', () => {
  const newer = sha(3);
  const middle = sha(2);
  const legacy = sha(1);
  const ghApi = fakeGh({
    workflowRuns: [
      legacyRun(newer, { head_branch: 'feature' }),
      legacyRun(newer, { event: 'pull_request' }),
      legacyRun(newer, { status: 'in_progress', conclusion: null }),
      legacyRun(newer, { conclusion: 'failure' }),
      legacyRun(legacy),
    ],
    checkRunsBySha: {},
  });
  const result = findLatestGreenMainSha(
    { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', checkName: 'kwf/ci' },
    { ghApi, isAncestor: () => true, listCommits: () => [newer, middle, legacy] }
  );
  assert.equal(result, legacy);
  assert.deepEqual(
    ghApi.calls.filter(path => path.includes('/check-runs?')),
    [
      `repos/${REPO}/commits/${newer}/check-runs?check_name=kwf%2Fci&per_page=100`,
      `repos/${REPO}/commits/${middle}/check-runs?check_name=kwf%2Fci&per_page=100`,
    ],
    'the commit the legacy lookup proved needs no check-run read'
  );
});

test('exact-sha selection checks the native Check Run first and falls back to head_sha', () => {
  const target = sha(2);
  const options = {
    repo: REPO,
    workflow: 'ci.yml',
    ancestor: 'HEAD',
    exactSha: target,
    checkName: 'kwf/ci',
  };
  const exactLegacyPath = `repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${target}&event=push&per_page=100`;
  const checkRunPath = `repos/${REPO}/commits/${target}/check-runs?check_name=kwf%2Fci&per_page=100`;

  const trustedGh = fakeGh({
    workflowRuns: [legacyRun(target)],
    checkRunsBySha: { [target]: [checkRun()] },
  });
  const trustedAncestors = [];
  assert.equal(
    findLatestGreenMainSha(options, {
      ghApi: trustedGh,
      isAncestor: (left, right) => {
        trustedAncestors.push([left, right]);
        return true;
      },
      listCommits: noGit.listCommits,
    }),
    target,
    'a trusted Check Run of the exact commit is accepted'
  );
  assert.deepEqual(trustedAncestors, [[target, 'HEAD']]);
  assert.deepEqual(trustedGh.calls, [checkRunPath], 'native Check Run is the single lookup');

  const legacyGh = fakeGh({
    workflowRuns: [legacyRun(target)],
    checkRunsBySha: {},
  });
  const legacyAncestors = [];
  assert.equal(
    findLatestGreenMainSha(options, {
      ghApi: legacyGh,
      isAncestor: (left, right) => {
        legacyAncestors.push([left, right]);
        return true;
      },
      listCommits: noGit.listCommits,
    }),
    target,
    'a successful main push run of the exact commit is accepted'
  );
  assert.deepEqual(legacyAncestors, [[target, 'HEAD']]);
  assert.deepEqual(legacyGh.calls, [checkRunPath, exactLegacyPath]);

  const legacyOnlyGh = fakeGh({ workflowRuns: [legacyRun(target)] });
  assert.equal(
    findLatestGreenMainSha(
      { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', exactSha: target },
      { ghApi: legacyOnlyGh, isAncestor: () => true, listCommits: noGit.listCommits }
    ),
    target,
    'exact-sha without a check name still uses the single head_sha query'
  );
  assert.deepEqual(legacyOnlyGh.calls, [exactLegacyPath]);

  const neitherGh = fakeGh({ workflowRuns: [], checkRunsBySha: {} });
  assert.equal(
    findLatestGreenMainSha(options, {
      ghApi: neitherGh,
      isAncestor: () => true,
      listCommits: noGit.listCommits,
    }),
    ''
  );
  assert.deepEqual(neitherGh.calls, [checkRunPath, exactLegacyPath]);

  const foreignGh = fakeGh({
    workflowRuns: [],
    checkRunsBySha: { [target]: [checkRun({ app: { id: 15368 } })] },
  });
  assert.equal(
    findLatestGreenMainSha(options, {
      ghApi: foreignGh,
      isAncestor: () => true,
      listCommits: noGit.listCommits,
    }),
    '',
    'a forged Check Run of the exact commit is not accepted'
  );
  assert.deepEqual(foreignGh.calls, [checkRunPath, exactLegacyPath]);

  const nonAncestorGh = fakeGh({
    workflowRuns: [legacyRun(target)],
    checkRunsBySha: { [target]: [checkRun()] },
  });
  assert.equal(
    findLatestGreenMainSha(options, {
      ghApi: nonAncestorGh,
      isAncestor: () => false,
      listCommits: noGit.listCommits,
    }),
    '',
    'a commit that is not an ancestor is rejected even with a trusted Check Run'
  );
  assert.deepEqual(nonAncestorGh.calls, [], 'the API is not consulted for a non-ancestor');
});

test('fails closed on API errors and malformed GitHub responses', () => {
  const options = { repo: REPO, workflow: 'ci.yml', ancestor: 'HEAD', checkName: 'kwf/ci' };
  assert.throws(
    () =>
      findLatestGreenMainSha(options, {
        ghApi: () => {
          throw new Error('HTTP 500: internal server error');
        },
        ...noGit,
      }),
    /HTTP 500/
  );
  assert.throws(
    () =>
      findLatestGreenMainSha(options, {
        ghApi: () => ({}),
        ...noGit,
      }),
    /Failed to parse workflow runs/
  );
  assert.throws(
    () =>
      findLatestGreenMainSha(options, {
        ghApi: fakeGh({ workflowRuns: [], checkRunsBySha: () => ({}) }),
        isAncestor: () => true,
        listCommits: () => [sha(1)],
      }),
    /Invalid check-runs response/
  );
});

test('omits the native Check Run lookup when no check name is supplied', () => {
  const newer = sha(3);
  const legacy = sha(1);
  const ghApi = fakeGh({
    workflowRuns: [legacyRun(legacy)],
    checkRunsBySha: { [newer]: [checkRun()] },
  });
  const result = findLatestGreenMainSha(
    { repo: REPO, workflow: 'deploy-production.yml', ancestor: 'HEAD' },
    {
      ghApi,
      isAncestor: () => true,
      listCommits: noGit.listCommits,
    }
  );
  assert.equal(result, legacy);
  assert.equal(
    ghApi.calls.some(path => path.includes('/check-runs?')),
    false,
    'a baseline workflow lookup must not read Check Runs'
  );
});

test('parseArgs validates flags and defaults the repository', () => {
  assert.deepEqual(parseArgs(['--workflow', 'ci.yml'], { GITHUB_REPOSITORY: REPO }), {
    repo: REPO,
    workflow: 'ci.yml',
    ancestor: '',
    exactSha: '',
    checkName: '',
    maxCommits: 40,
  });
  assert.deepEqual(
    parseArgs(
      [
        '--repo',
        'o/r',
        '--workflow',
        'ci.yml',
        '--ancestor',
        'refs/remotes/origin/main',
        '--exact-sha',
        sha(1),
        '--check-name',
        'kwf/ci',
        '--max-commits',
        '100',
      ],
      {}
    ),
    {
      repo: 'o/r',
      workflow: 'ci.yml',
      ancestor: 'refs/remotes/origin/main',
      exactSha: sha(1),
      checkName: 'kwf/ci',
      maxCommits: 100,
    }
  );
  for (const [argv, pattern] of [
    [['--workflow', 'ci.yml'], /--repo/],
    [['--repo', 'bad', '--workflow', 'ci.yml'], /--repo/],
    [['--repo', 'o/r'], /--workflow/],
    [['--repo', 'o/r', '--workflow', '../ci.yml'], /--workflow/],
    [['--repo', 'o/r', '--workflow', 'ci.yml', '--exact-sha', 'abc'], /--exact-sha/],
    [['--repo', 'o/r', '--workflow', 'ci.yml', '--ancestor', '--evil'], /--ancestor/],
    [['--repo', 'o/r', '--workflow', 'ci.yml', '--max-commits', '0'], /--max-commits/],
    [['--repo', 'o/r', '--workflow', 'ci.yml', '--max-commits', '101'], /--max-commits/],
    [['--repo', 'o/r', '--workflow', 'ci.yml', '--max-commits', 'abc'], /--max-commits/],
    [['--repo', 'o/r', '--workflow', 'ci.yml', '--unknown'], /Unknown argument/],
    [['--repo'], /Missing value/],
  ]) {
    assert.throws(() => parseArgs(argv, {}), pattern, argv.join(' '));
  }
});

test('hasTrustedNativeCheckSuccess checks the exact name, state, and app id', () => {
  assert.equal(hasTrustedNativeCheckSuccess({ check_runs: [checkRun()] }, 'kwf/ci'), true);
  for (const run of [
    checkRun({ app: { id: 15368 } }),
    checkRun({ status: 'in_progress' }),
    checkRun({ conclusion: 'failure' }),
    checkRun({ conclusion: 'neutral' }),
    checkRun({ conclusion: 'skipped' }),
    checkRun({ conclusion: 'cancelled' }),
    checkRun({ name: 'kwf/kilo-app-ci' }),
  ]) {
    assert.equal(hasTrustedNativeCheckSuccess({ check_runs: [run] }, 'kwf/ci'), false);
  }
  assert.throws(() => hasTrustedNativeCheckSuccess({}, 'kwf/ci'), /Invalid check-runs response/);
});

test('the CLI prints the selected SHA and exits non-zero when the API fails', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'green-main-cli-'));
  const bin = join(workspace, 'bin');
  mkdirSync(bin, { recursive: true });
  const script = fileURLToPath(new URL('./find-green-main-sha.mjs', import.meta.url));
  const run = (ghBody, args = ['--repo', REPO, '--workflow', 'ci.yml']) => {
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${ghBody}\n`, { mode: 0o755 });
    return spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
  };

  try {
    const green = sha(1);
    const success = run(
      `printf '%s\\n' '{"workflow_runs":[{"head_sha":"${green}","head_branch":"main","event":"push","status":"completed","conclusion":"success","created_at":"2026-01-01T00:00:00Z"}]}'`
    );
    assert.equal(success.status, 0, success.stderr);
    assert.equal(success.stdout, `${green}\n`);

    const apiError = run('echo "HTTP 500: internal server error" >&2; exit 1');
    assert.notEqual(apiError.status, 0);
    assert.equal(apiError.stdout, '');
    assert.match(apiError.stderr, /Failed to look up/);
    assert.match(apiError.stderr, /HTTP 500/);

    const parseError = run("printf 'not json\\n'");
    assert.notEqual(parseError.status, 0);
    assert.equal(parseError.stdout, '');
    assert.match(parseError.stderr, /Failed to parse GitHub API response/);

    const emptyDir = join(workspace, 'empty');
    mkdirSync(emptyDir, { recursive: true });
    const missingGh = spawnSync(
      process.execPath,
      [script, '--repo', REPO, '--workflow', 'ci.yml'],
      { encoding: 'utf8', env: { ...process.env, PATH: emptyDir } }
    );
    assert.notEqual(missingGh.status, 0);
    assert.equal(missingGh.stdout, '');
    assert.match(missingGh.stderr, /Failed to look up/);
    assert.match(missingGh.stderr, /ENOENT|Command failed/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('the exported jq filters project raw workflow-run and check-run payloads', () => {
  const rawWorkflowRuns = {
    total_count: 2,
    workflow_runs: [
      {
        id: 9001,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: null,
        head_sha: sha(1),
        created_at: '2026-01-02T00:00:00Z',
        updated_at: '2026-01-02T00:05:00Z',
        run_attempt: 1,
        head_commit: { id: sha(1), message: 'pending' },
        repository: { full_name: REPO },
      },
      {
        ...legacyRun(sha(2)),
        id: 9002,
        run_number: 42,
        updated_at: '2026-01-01T00:05:00Z',
        html_url: `https://github.com/${REPO}/actions/runs/9002`,
      },
    ],
  };
  const workflowProjected = JSON.parse(
    execFileSync('jq', [WORKFLOW_RUNS_JQ], {
      input: JSON.stringify(rawWorkflowRuns),
      encoding: 'utf8',
    })
  );
  assert.deepEqual(workflowProjected, {
    workflow_runs: [
      {
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: null,
        head_sha: sha(1),
        created_at: '2026-01-02T00:00:00Z',
      },
      {
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        head_sha: sha(2),
        created_at: '2026-01-01T00:00:00Z',
      },
    ],
  });

  const rawCheckRuns = {
    total_count: 3,
    check_runs: [
      {
        id: 7001,
        name: 'kwf/ci',
        status: 'completed',
        conclusion: 'success',
        app: {
          id: KWF_PUBLISHER_APP_ID,
          slug: 'kilo-kwf-publisher',
          name: 'Kilo KWF Publisher',
          owner: { login: 'Kilo-Org' },
        },
        check_suite: { id: 1 },
        output: { title: 'ok', summary: 'ok' },
      },
      {
        id: 7002,
        name: 'kwf/ci',
        status: 'in_progress',
        conclusion: null,
        app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
      },
      {
        id: 7003,
        name: 'other',
        status: 'completed',
        conclusion: 'success',
        app: null,
      },
    ],
  };
  const checkProjected = JSON.parse(
    execFileSync('jq', [CHECK_RUNS_JQ], {
      input: JSON.stringify(rawCheckRuns),
      encoding: 'utf8',
    })
  );
  assert.deepEqual(checkProjected, {
    check_runs: [
      {
        name: 'kwf/ci',
        status: 'completed',
        conclusion: 'success',
        app: { id: KWF_PUBLISHER_APP_ID },
      },
      { name: 'kwf/ci', status: 'in_progress', conclusion: null, app: { id: 15368 } },
      { name: 'other', status: 'completed', conclusion: 'success', app: { id: null } },
    ],
  });
  assert.equal(hasTrustedNativeCheckSuccess(checkProjected, 'kwf/ci'), true);
});

test('the CLI runs the exported jq filters end to end on raw GitHub payloads', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'green-main-cli-jq-'));
  const bin = join(workspace, 'bin');
  mkdirSync(bin, { recursive: true });
  const workflowPayloadPath = join(workspace, 'workflow-runs.json');
  const checkPayloadPath = join(workspace, 'check-runs.json');
  const argsPath = join(workspace, 'args');
  const script = fileURLToPath(new URL('./find-green-main-sha.mjs', import.meta.url));
  try {
    const pending = sha(3);
    const green = sha(1);
    const target = sha(2);
    writeFileSync(
      workflowPayloadPath,
      JSON.stringify({
        total_count: 3,
        workflow_runs: [
          {
            id: 1,
            head_sha: pending,
            head_branch: 'main',
            event: 'push',
            status: 'completed',
            conclusion: null,
            created_at: '2026-01-03T00:00:00Z',
            head_commit: { message: 'pending' },
            repository: { full_name: REPO },
          },
          {
            ...legacyRun(green),
            id: 2,
            run_attempt: 2,
            head_commit: { message: 'green' },
            repository: { full_name: REPO },
          },
          {
            id: 3,
            head_sha: pending,
            head_branch: 'feature',
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-01-02T00:00:00Z',
            head_commit: { message: 'feature' },
          },
        ],
      })
    );
    writeFileSync(
      checkPayloadPath,
      JSON.stringify({
        total_count: 2,
        check_runs: [
          {
            id: 10,
            name: 'kwf/ci',
            status: 'completed',
            conclusion: 'success',
            app: { id: 15368, slug: 'github-actions', name: 'GitHub Actions' },
            output: { title: 'forged' },
          },
          {
            id: 11,
            name: 'kwf/ci',
            status: 'completed',
            conclusion: 'success',
            app: {
              id: KWF_PUBLISHER_APP_ID,
              slug: 'kilo-kwf-publisher',
              name: 'Kilo KWF Publisher',
            },
            check_suite: { id: 7 },
            output: { title: 'ok' },
          },
        ],
      })
    );
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
printf '%s\\n' "$*" > "$GH_ARGS"
jq_expr=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--jq" ]; then jq_expr="$arg"; fi
  previous="$arg"
done
case "$2" in
  *"/check-runs?"*) payload="$GH_CHECK_PAYLOAD" ;;
  *) payload="$GH_WORKFLOW_PAYLOAD" ;;
esac
if [ "\${GH_STUB_JQ:-}" = "1" ] && [ -n "$jq_expr" ]; then
  jq "$jq_expr" < "$payload"
else
  cat "$payload"
fi
`,
      { mode: 0o755 }
    );
    const runCli = args =>
      spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_ARGS: argsPath,
          GH_WORKFLOW_PAYLOAD: workflowPayloadPath,
          GH_CHECK_PAYLOAD: checkPayloadPath,
          GH_STUB_JQ: '1',
        },
      });

    const runsResult = runCli(['--repo', REPO, '--workflow', 'ci.yml']);
    assert.equal(runsResult.status, 0, runsResult.stderr);
    assert.equal(runsResult.stdout, `${green}\n`);
    assert.match(readFileSync(argsPath, 'utf8'), /--jq \{workflow_runs:/);

    const checkResult = runCli([
      '--repo',
      REPO,
      '--workflow',
      'ci.yml',
      '--exact-sha',
      target,
      '--check-name',
      'kwf/ci',
    ]);
    assert.equal(checkResult.status, 0, checkResult.stderr);
    assert.equal(checkResult.stdout, `${target}\n`);
    const checkArgs = readFileSync(argsPath, 'utf8');
    assert.match(checkArgs, /commits\/[0-9a-f]{40}\/check-runs\?check_name=kwf%2Fci/);
    assert.match(checkArgs, /--jq \{check_runs:/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('the CLI succeeds on a GitHub response larger than the default execFileSync buffer', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'green-main-cli-large-'));
  const bin = join(workspace, 'bin');
  mkdirSync(bin, { recursive: true });
  const payloadPath = join(workspace, 'payload.json');
  const argsPath = join(workspace, 'args');
  const script = fileURLToPath(new URL('./find-green-main-sha.mjs', import.meta.url));
  try {
    const green = sha(1);
    const payload = JSON.stringify({
      total_count: 1,
      workflow_runs: [
        {
          ...legacyRun(green),
          id: 9003,
          head_commit: { id: green, message: 'green' },
          repository: { full_name: REPO },
          padding: 'x'.repeat(1_300_000),
        },
      ],
    });
    assert.ok(payload.length > 1_200_000);
    writeFileSync(payloadPath, payload);
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
printf '%s\\n' "$*" > "$GH_ARGS"
jq_expr=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--jq" ]; then jq_expr="$arg"; fi
  previous="$arg"
done
if [ "\${GH_STUB_JQ:-}" = "1" ] && [ -n "$jq_expr" ]; then
  jq "$jq_expr" < "$GH_PAYLOAD"
else
  cat "$GH_PAYLOAD"
fi
`,
      { mode: 0o755 }
    );
    const result = spawnSync(process.execPath, [script, '--repo', REPO, '--workflow', 'ci.yml'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GH_PAYLOAD: payloadPath,
        GH_ARGS: argsPath,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${green}\n`);
    const invoked = readFileSync(argsPath, 'utf8');
    assert.match(invoked, /--jq/);
    assert.match(invoked, /\{workflow_runs: \[\.workflow_runs\[\]/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

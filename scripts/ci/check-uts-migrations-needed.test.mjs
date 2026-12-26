import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { checkUtsMigrationsNeeded, sanitizeOutputValue } from './check-uts-migrations-needed.mjs';

const BEFORE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const RUN_ID = '123456';
const ATTEMPT = '1';

function baseInput(overrides = {}) {
  return {
    eventName: 'push',
    ref: 'refs/heads/main',
    repository: 'Kilo-Org/cloud',
    beforeSha: BEFORE,
    headSha: HEAD,
    cwd: '/repo',
    ...overrides,
  };
}

function makeGit({
  resolvable = [BEFORE, HEAD],
  diffOutput = '',
  fetchSucceeds = true,
  diffThrows = false,
  fetchAdds = null,
} = {}) {
  const commits = new Set(resolvable);
  const calls = [];
  function git(args) {
    calls.push(args);
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const sha = args[2].replace(/\^\{commit\}$/, '');
      if (commits.has(sha)) return `${sha}\n`;
      throw new Error('missing commit');
    }
    if (args[0] === 'fetch') {
      if (!fetchSucceeds) throw new Error('fetch failed');
      if (fetchAdds) commits.add(fetchAdds);
      return '';
    }
    if (args[0] === 'diff') {
      if (diffThrows) throw new Error('diff failed');
      return diffOutput;
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  }
  return { git, calls };
}

function makeGh({ runsOutput = '', jobsOutputs = {}, throwOn = null } = {}) {
  const calls = [];
  function gh(args) {
    calls.push(args);
    const endpoint = args.find(arg => arg.startsWith('repos/')) ?? '';
    if (throwOn === 'runs' && endpoint.endsWith('/runs')) throw new Error('gh runs failed');
    if (endpoint.endsWith('/runs')) return runsOutput;
    if (endpoint.includes('/jobs')) {
      if (throwOn === 'jobs') throw new Error('gh jobs failed');
      const runMatch = endpoint.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs/);
      const key = runMatch ? `${runMatch[1]}:${runMatch[2]}` : '';
      if (key in jobsOutputs) return jobsOutputs[key];
      return '';
    }
    throw new Error(`unexpected gh endpoint: ${endpoint}`);
  }
  return { gh, calls };
}

function successRunsRow({ id = RUN_ID, attempt = ATTEMPT, sha = BEFORE } = {}) {
  return `${id}\t${attempt}\t${sha}\tmain\tpush\tcompleted\tsuccess\n`;
}

function successJobRow({
  name = 'uts-migrations / migrate',
  conclusion = 'success',
  status = 'completed',
  sha = BEFORE,
} = {}) {
  return `${name}\t${conclusion}\t${status}\t${sha}\n`;
}

function evaluate({ gitOptions, ghOptions, input = {} } = {}) {
  const { git, calls: gitCalls } = makeGit(gitOptions);
  const { gh, calls: ghCalls } = makeGh(ghOptions);
  const outcome = checkUtsMigrationsNeeded(baseInput(input), { git, gh });
  return { outcome, gitCalls, ghCalls };
}

test('workflow_dispatch and other non-main-push contexts always run migrations', () => {
  for (const [label, overrides] of [
    ['workflow_dispatch', { eventName: 'workflow_dispatch' }],
    ['pull_request', { eventName: 'pull_request' }],
    ['non-main ref', { ref: 'refs/heads/feature' }],
    ['wrong repo', { repository: 'Other/cloud' }],
    ['empty event', { eventName: '' }],
    ['empty ref', { ref: '' }],
    ['empty repo', { repository: '' }],
  ]) {
    const { outcome, gitCalls, ghCalls } = evaluate({ input: overrides });
    assert.equal(outcome.runMigrate, true, label);
    assert.equal(gitCalls.length, 0, label);
    assert.equal(ghCalls.length, 0, label);
  }
});

test('invalid, zero, or missing BEFORE_SHA/HEAD_SHA fails closed without calling git', () => {
  for (const overrides of [
    { beforeSha: '0'.repeat(40) },
    { beforeSha: 'a'.repeat(39) },
    { beforeSha: 'A'.repeat(40) },
    { beforeSha: 'not-a-sha' },
    { beforeSha: '' },
    { headSha: '0'.repeat(40) },
    { headSha: 'b'.repeat(39) },
    { headSha: '' },
  ]) {
    const { outcome, gitCalls } = evaluate({ input: overrides });
    assert.equal(outcome.runMigrate, true, JSON.stringify(overrides));
    assert.equal(gitCalls.length, 0, JSON.stringify(overrides));
  }
});

test('BEFORE_SHA missing locally is fetched with depth=1 and then verified', () => {
  const { outcome, gitCalls, ghCalls } = evaluate({
    gitOptions: { resolvable: [HEAD], fetchAdds: BEFORE, diffOutput: '' },
    ghOptions: {
      runsOutput: successRunsRow(),
      jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: successJobRow() },
    },
  });
  assert.equal(outcome.runMigrate, false);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'fetch'),
    ['fetch', '--depth=1', 'origin', BEFORE]
  );
  assert.ok(gitCalls.some(args => args[0] === 'diff'));
  assert.equal(ghCalls.length, 2);
});

test('BEFORE_SHA unresolvable after fetch fails closed', () => {
  const missing = evaluate({
    gitOptions: { resolvable: [HEAD], fetchSucceeds: false },
  });
  assert.equal(missing.outcome.runMigrate, true);
  assert.match(missing.outcome.reason, /not resolvable/);

  const stillMissing = evaluate({
    gitOptions: { resolvable: [HEAD], fetchSucceeds: true, fetchAdds: null },
  });
  assert.equal(stillMissing.outcome.runMigrate, true);
  assert.match(stillMissing.outcome.reason, /still not resolvable/);
});

test('HEAD_SHA must resolve locally', () => {
  const { outcome, gitCalls } = evaluate({
    gitOptions: { resolvable: [BEFORE] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /HEAD_SHA is not resolvable/);
  assert.ok(!gitCalls.some(args => args[0] === 'diff'));
});

test('diff failure fails closed', () => {
  const { outcome, ghCalls } = evaluate({
    gitOptions: { diffThrows: true },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /Could not diff/);
  assert.equal(ghCalls.length, 0);
});

test('any UTS migration or launcher input change runs migrations', () => {
  for (const path of [
    'services/uts/migrations/0002_more.sql',
    'services/uts/drizzle/0001_old.sql',
    'services/uts/drizzle/meta/_journal.json',
    'services/uts/scripts/migrate.ts',
    'services/uts/scripts/ci-migrate.sh',
    'services/uts/production-migration-target.json',
    'services/uts/drizzle.config.ts',
    'services/uts/package.json',
    'packages/sts-contracts/src/index.ts',
    'package.json',
    'pnpm-workspace.yaml',
    'patches/pg@8.23.1.patch',
    '.github/workflows/ci.yml',
    '.github/workflows/uts-production-migrations.yml',
    '.github/actions/sts-db-lease/action.yml',
    'scripts/ci/check-uts-migrations-needed.mjs',
    'pnpm-lock.yaml',
    '.nvmrc',
  ]) {
    const { outcome, gitCalls, ghCalls } = evaluate({
      gitOptions: { diffOutput: `docs/readme.md\0${path}\0` },
      ghOptions: {
        runsOutput: successRunsRow(),
        jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: successJobRow() },
      },
    });
    assert.equal(outcome.runMigrate, true, path);
    assert.match(outcome.reason, /UTS migration input changed/, path);
    assert.ok(
      gitCalls.some(args => args[0] === 'diff'),
      path
    );
    assert.equal(ghCalls.length, 0, path);
  }
});

test('unrelated edit with verified completed successful prior main migrate job skips migration', () => {
  const { outcome, gitCalls, ghCalls } = evaluate({
    gitOptions: { diffOutput: 'apps/web/src/page.tsx\0docs/readme.md\0' },
    ghOptions: {
      runsOutput: successRunsRow(),
      jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: successJobRow() },
    },
  });
  assert.equal(outcome.runMigrate, false);
  assert.match(outcome.reason, new RegExp(BEFORE));

  const diffCall = gitCalls.find(args => args[0] === 'diff');
  assert.deepEqual(diffCall, ['diff', '-z', '--no-renames', '--name-only', BEFORE, HEAD]);

  const runsCall = ghCalls.find(args => args.some(arg => arg.endsWith('/runs')));
  for (const expected of [
    'repos/Kilo-Org/cloud/actions/workflows/ci.yml/runs',
    'branch=main',
    'event=push',
    `head_sha=${BEFORE}`,
    '--paginate',
  ]) {
    assert.ok(runsCall.includes(expected), `runs query must include ${expected}`);
  }
  assert.ok(
    !runsCall.includes('status=success'),
    'runs query must rely on local status and conclusion validation, not the lagging status index'
  );
  const jobsCall = ghCalls.find(args => args.some(arg => arg.includes('/jobs')));
  assert.ok(
    jobsCall.includes(
      `repos/Kilo-Org/cloud/actions/runs/${RUN_ID}/attempts/${ATTEMPT}/jobs?per_page=100`
    )
  );
  assert.ok(jobsCall.includes('--paginate'));
});

test('non-ASCII, quoted, and newline-containing paths are parsed with -z delimiter', () => {
  const { outcome } = evaluate({
    gitOptions: {
      diffOutput: 'docs/café "notes"\nline2.md\0docs/另一份.md\0',
    },
    ghOptions: {
      runsOutput: successRunsRow(),
      jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: successJobRow() },
    },
  });
  assert.equal(outcome.runMigrate, false);

  const changed = evaluate({
    gitOptions: {
      diffOutput: 'docs/café "notes".md\0services/uts/migrations/0001_café "x".sql\0',
    },
    ghOptions: {
      runsOutput: successRunsRow(),
      jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: successJobRow() },
    },
  });
  assert.equal(changed.outcome.runMigrate, true);
  assert.match(changed.outcome.reason, /UTS migration input changed/);
});

test('missing, failed, or non-main-push prior CI run fails closed', () => {
  const cases = [
    { label: 'no runs', runsOutput: '' },
    {
      label: 'failed conclusion',
      runsOutput: `${RUN_ID}\t${ATTEMPT}\t${BEFORE}\tmain\tpush\tcompleted\tfailure\n`,
    },
    {
      label: 'in progress',
      runsOutput: `${RUN_ID}\t${ATTEMPT}\t${BEFORE}\tmain\tpush\tin_progress\tsuccess\n`,
    },
    {
      label: 'not main branch',
      runsOutput: `${RUN_ID}\t${ATTEMPT}\t${BEFORE}\tfeature\tpush\tcompleted\tsuccess\n`,
    },
    {
      label: 'not push event',
      runsOutput: `${RUN_ID}\t${ATTEMPT}\t${BEFORE}\tmain\tworkflow_dispatch\tcompleted\tsuccess\n`,
    },
    {
      label: 'different head sha',
      runsOutput: successRunsRow({ sha: OTHER }),
    },
  ];
  for (const testCase of cases) {
    const { outcome, ghCalls } = evaluate({
      ghOptions: {
        runsOutput: testCase.runsOutput,
        jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: successJobRow() },
      },
    });
    assert.equal(outcome.runMigrate, true, testCase.label);
    assert.match(
      outcome.reason,
      /No successful main-push CI run|No successful UTS migrate job/,
      testCase.label
    );
    assert.ok(!ghCalls.some(args => args.some(arg => arg.includes('/jobs'))), testCase.label);
  }
});

test('prior CI run without a completed successful uts-migrations / migrate job fails closed', () => {
  const cases = [
    { label: 'no jobs', output: '' },
    {
      label: 'job failed',
      output: successJobRow({ conclusion: 'failure' }),
    },
    {
      label: 'job in progress',
      output: successJobRow({ status: 'in_progress' }),
    },
    {
      label: 'job skipped',
      output: successJobRow({ conclusion: 'skipped' }),
    },
    {
      label: 'wrong job name',
      output: successJobRow({ name: 'uts-migrations / build' }),
    },
    {
      label: 'job wrong head sha',
      output: successJobRow({ sha: OTHER }),
    },
  ];
  for (const testCase of cases) {
    const { outcome } = evaluate({
      ghOptions: {
        runsOutput: successRunsRow(),
        jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: testCase.output },
      },
    });
    assert.equal(outcome.runMigrate, true, testCase.label);
    assert.match(outcome.reason, /No successful UTS migrate job found/, testCase.label);
  }
});

test('gh api errors and malformed responses fail closed', () => {
  const runsError = evaluate({
    ghOptions: { throwOn: 'runs' },
  });
  assert.equal(runsError.outcome.runMigrate, true);
  assert.match(runsError.outcome.reason, /Could not query prior main CI runs/);

  const jobsError = evaluate({
    ghOptions: {
      runsOutput: successRunsRow(),
      throwOn: 'jobs',
    },
  });
  assert.equal(jobsError.outcome.runMigrate, true);
  assert.match(jobsError.outcome.reason, /Could not query jobs/);

  for (const [label, ghOptions] of [
    ['malformed runs row', { runsOutput: 'bad\trow\n' }],
    ['non-numeric run id', { runsOutput: successRunsRow({ id: 'abc' }) }],
    ['non-numeric attempt', { runsOutput: successRunsRow({ attempt: 'x' }) }],
    [
      'malformed jobs row',
      { runsOutput: successRunsRow(), jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: 'only\tthree\n' } },
    ],
  ]) {
    const { outcome } = evaluate({ ghOptions });
    assert.equal(outcome.runMigrate, true, label);
    assert.match(outcome.reason, /Malformed/, label);
  }
});

test('paginated candidate runs: a later matching run with a successful job skips migration', () => {
  const secondRunId = '789';
  const secondAttempt = '2';
  const { outcome, ghCalls } = evaluate({
    ghOptions: {
      runsOutput:
        successRunsRow() + successRunsRow({ id: secondRunId, attempt: secondAttempt, sha: BEFORE }),
      jobsOutputs: {
        [`${RUN_ID}:${ATTEMPT}`]: successJobRow({ conclusion: 'failure' }),
        [`${secondRunId}:${secondAttempt}`]: successJobRow(),
      },
    },
  });
  assert.equal(outcome.runMigrate, false);
  const jobQueries = ghCalls.filter(args => args.some(arg => arg.includes('/jobs')));
  assert.equal(jobQueries.length, 2);
});

test('CLI prints GITHUB_OUTPUT-compatible lines and fails closed without github context', () => {
  const script = fileURLToPath(new URL('./check-uts-migrations-needed.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  });
  const lines = output.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'run_migrate=true');
  assert.match(lines[1], /^reason=\S/);
  assert.equal(
    sanitizeOutputValue('  bad\nreason\twith\r\nnewlines  '),
    'bad reason with newlines'
  );
});

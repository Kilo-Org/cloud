import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  LOOKUP_DEADLINE_MS,
  MAX_BASE_SEARCH_ANCESTORS,
  checkUtsMigrationsNeeded,
  sanitizeOutputValue,
} from './check-uts-migrations-needed.mjs';

const BEFORE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const MID = 'd'.repeat(40);
const OLD = 'e'.repeat(40);
const RUN_ID = '123456';
const ATTEMPT = '1';
const WORKFLOW_ID = '999';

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
  chain = [HEAD, BEFORE],
  visibleChain = null,
  resolvable = null,
  logOutput = '',
  logByBase = {},
  logThrows = false,
  shallow = false,
  fetchSucceeds = true,
  revListThrows = false,
  latencyMs = 0,
  clock = { t: 0 },
} = {}) {
  const commits = new Set(resolvable ?? chain);
  let visible = [...(visibleChain ?? chain)];
  let deepened = false;
  const calls = [];
  const timeouts = [];
  function git(args, _cwd, { timeoutMs = Number.POSITIVE_INFINITY } = {}) {
    calls.push(args);
    timeouts.push(timeoutMs);
    if (latencyMs > 0) {
      if (latencyMs > timeoutMs) {
        clock.t += timeoutMs;
        throw new Error('git timed out');
      }
      clock.t += latencyMs;
    }
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const sha = args[2].replace(/\^\{commit\}$/, '');
      if (commits.has(sha)) return `${sha}\n`;
      throw new Error('missing commit');
    }
    if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
      return `${shallow && !deepened}\n`;
    }
    if (args[0] === 'rev-list') {
      if (revListThrows) throw new Error('rev-list failed');
      const maxArg = args.find(arg => arg.startsWith('--max-count='));
      const max = maxArg ? Number(maxArg.split('=')[1]) : visible.length;
      return `${visible.slice(0, max).join('\n')}\n`;
    }
    if (args[0] === 'fetch') {
      if (!fetchSucceeds) throw new Error('fetch failed');
      deepened = true;
      visible = [...chain];
      for (const sha of chain) commits.add(sha);
      return '';
    }
    if (args[0] === 'log') {
      if (logThrows) throw new Error('log failed');
      const base = args.at(-1).split('..')[0];
      return base in logByBase ? logByBase[base] : logOutput;
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  }
  return { git, calls, timeouts, clock };
}

function countRows(output) {
  return output.split('\n').filter(line => line !== '').length;
}

function makeGh({
  runsRows = [],
  rawRunsPages = null,
  jobsByRun = {},
  jobsTotalByRun = {},
  rawJobsByRun = {},
  workflowOutput = `${WORKFLOW_ID}\t.github/workflows/ci.yml\tactive\n`,
  throwOn = null,
  throwOnRunJobs = null,
  latencyMs = 0,
  clock = { t: 0 },
} = {}) {
  const calls = [];
  function gh(args, { timeoutMs = Number.POSITIVE_INFINITY } = {}) {
    calls.push(args);
    if (latencyMs > 0) {
      if (latencyMs > timeoutMs) {
        clock.t += timeoutMs;
        throw new Error('gh timed out');
      }
      clock.t += latencyMs;
    }
    const endpoint = args.find(arg => arg.startsWith('repos/')) ?? '';
    if (endpoint.endsWith('/actions/workflows/ci.yml')) {
      if (throwOn === 'workflow') throw new Error('gh workflow failed');
      return workflowOutput;
    }
    if (endpoint.endsWith('/runs')) {
      if (throwOn === 'runs') throw new Error('gh runs failed');
      const pageArg = args.find(arg => arg.startsWith('page='));
      const page = pageArg ? Number(pageArg.slice('page='.length)) : 1;
      if (rawRunsPages) return rawRunsPages[page - 1] ?? `__total__\t${runsRows.length}\n`;
      const pageRows = runsRows.slice((page - 1) * 100, page * 100);
      return `__total__\t${runsRows.length}\n${pageRows.join('')}`;
    }
    if (endpoint.includes('/jobs')) {
      const runMatch = endpoint.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs/);
      const key = runMatch ? `${runMatch[1]}:${runMatch[2]}` : '';
      if (throwOn === 'jobs') throw new Error('gh jobs failed');
      if (throwOnRunJobs && runMatch && runMatch[1] === throwOnRunJobs) {
        throw new Error('gh jobs failed for run');
      }
      if (key in rawJobsByRun) return rawJobsByRun[key];
      const rows = jobsByRun[key] ?? '';
      const total = jobsTotalByRun[key] ?? countRows(rows);
      return `__total__\t${total}\n${rows}`;
    }
    throw new Error(`unexpected gh endpoint: ${endpoint}`);
  }
  return { gh, calls, clock };
}

function runsRow({
  id = RUN_ID,
  attempt = ATTEMPT,
  sha = BEFORE,
  branch = 'main',
  event = 'push',
  status = 'completed',
  conclusion = 'success',
  workflowId = WORKFLOW_ID,
  path = '.github/workflows/ci.yml',
  repository = 'Kilo-Org/cloud',
  headRepository = 'Kilo-Org/cloud',
} = {}) {
  return `${id}\t${attempt}\t${sha}\t${branch}\t${event}\t${status}\t${conclusion}\t${workflowId}\t${path}\t${repository}\t${headRepository}\n`;
}

function jobRow({
  name = 'uts-migrations / migrate',
  conclusion = 'success',
  status = 'completed',
  sha = BEFORE,
} = {}) {
  return `${name}\t${conclusion}\t${status}\t${sha}\n`;
}

function verified(sha = BEFORE, rowOverrides = {}, jobOverrides = {}) {
  return {
    runsRows: [runsRow({ sha, ...rowOverrides })],
    jobsByRun: {
      [`${rowOverrides.id ?? RUN_ID}:${rowOverrides.attempt ?? ATTEMPT}`]: jobRow({
        sha,
        ...jobOverrides,
      }),
    },
  };
}

function combineGh(...parts) {
  const merged = { runsRows: [], jobsByRun: {} };
  for (const part of parts) {
    merged.runsRows.push(...(part.runsRows ?? []));
    Object.assign(merged.jobsByRun, part.jobsByRun ?? {});
    for (const [key, value] of Object.entries(part)) {
      if (key !== 'runsRows' && key !== 'jobsByRun') merged[key] = value;
    }
  }
  return merged;
}

function evaluate({ gitOptions = {}, ghOptions = {}, input = {} } = {}) {
  const clock = ghOptions.clock ?? gitOptions.clock ?? { t: 0 };
  const { git, calls: gitCalls, timeouts: gitTimeouts } = makeGit({ ...gitOptions, clock });
  const { gh, calls: ghCalls } = makeGh({ ...ghOptions, clock });
  const outcome = checkUtsMigrationsNeeded(baseInput(input), { git, gh, now: () => clock.t });
  return { outcome, gitCalls, ghCalls, clock, gitTimeouts };
}

const LOG_ARGS = base => [
  'log',
  '-z',
  '--first-parent',
  '-m',
  '--no-renames',
  '--name-only',
  '--format=',
  `${base}..${HEAD}`,
];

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

test('HEAD_SHA must resolve locally', () => {
  const { outcome, gitCalls } = evaluate({
    gitOptions: { resolvable: [BEFORE] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /HEAD_SHA is not resolvable/);
  assert.ok(!gitCalls.some(args => args[0] === 'log'));
});

test('unavailable first-parent history fails closed', () => {
  const { outcome } = evaluate({
    gitOptions: { revListThrows: true },
    ghOptions: verified(),
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /verification required/);
});

test('shallow checkout is deepened once to find an older verified base', () => {
  const { outcome, gitCalls } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      visibleChain: [HEAD, MID],
      shallow: true,
      logByBase: { [OLD]: 'docs/readme.md\0' },
    },
    ghOptions: verified(OLD),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, OLD);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'fetch'),
    ['fetch', `--depth=${MAX_BASE_SEARCH_ANCESTORS + 1}`, 'origin', HEAD]
  );
});

test('a failed deepen fetch fails closed instead of skipping', () => {
  const { outcome } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      visibleChain: [HEAD, MID],
      shallow: true,
      fetchSucceeds: false,
    },
    ghOptions: verified(OLD),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /verification required/);
});

test('range traversal failure fails closed', () => {
  const { outcome } = evaluate({
    gitOptions: { logThrows: true },
    ghOptions: verified(),
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, BEFORE);
  assert.match(outcome.reason, /verification required/);
});

test('any UTS migration or launcher input change in the examined range runs migrations', () => {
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
    const { outcome, gitCalls } = evaluate({
      gitOptions: { logOutput: `docs/readme.md\0${path}\0` },
      ghOptions: verified(),
    });
    assert.equal(outcome.runMigrate, true, path);
    assert.equal(outcome.baseSha, BEFORE, path);
    assert.match(outcome.reason, /UTS migration input changed/, path);
    assert.deepEqual(
      gitCalls.find(args => args[0] === 'log'),
      LOG_ARGS(BEFORE),
      path
    );
  }
});

test('a path changed and reverted inside the range still runs migrations (per-commit union)', () => {
  const { outcome, gitCalls } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      logByBase: {
        [OLD]: 'services/uts/drizzle/0001_m.sql\0services/uts/drizzle/0001_m.sql\0docs/readme.md\0',
      },
    },
    ghOptions: combineGh(
      {
        runsRows: [runsRow({ sha: MID, status: 'in_progress', conclusion: '' })],
      },
      verified(OLD, { id: '777' })
    ),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, OLD);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'log'),
    LOG_ARGS(OLD)
  );
});

test('consecutive pushes: unrelated edit with the immediate parent verified skips migration', () => {
  const { outcome, gitCalls, ghCalls } = evaluate({
    gitOptions: { logOutput: 'apps/web/src/page.tsx\0docs/readme.md\0' },
    ghOptions: verified(),
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
  assert.equal(outcome.headSha, HEAD);

  assert.deepEqual(
    gitCalls.find(args => args[0] === 'log'),
    LOG_ARGS(BEFORE)
  );

  const workflowCall = ghCalls.find(args =>
    args.some(arg => arg.endsWith('/actions/workflows/ci.yml'))
  );
  assert.ok(workflowCall, 'canonical workflow id and path are resolved first');

  const runsCall = ghCalls.find(args => args.some(arg => arg.endsWith('/runs')));
  for (const expected of [
    `repos/Kilo-Org/cloud/actions/workflows/${WORKFLOW_ID}/runs`,
    'branch=main',
    'event=push',
    'per_page=100',
    'page=1',
  ]) {
    assert.ok(runsCall.includes(expected), `runs query must include ${expected}`);
  }
  assert.ok(
    !runsCall.some(arg => arg.startsWith('head_sha=')),
    'runs are listed once and indexed by head SHA, not queried per ancestor'
  );
  assert.ok(!runsCall.includes('--paginate'), 'run pages are bounded and fetched explicitly');
  const jobsCall = ghCalls.find(args => args.some(arg => arg.includes('/jobs')));
  assert.ok(
    jobsCall.includes(
      `repos/Kilo-Org/cloud/actions/runs/${RUN_ID}/attempts/${ATTEMPT}/jobs?per_page=100`
    )
  );
  assert.ok(jobsCall.includes('--paginate'));
});

test('replaced push: a migration in a run cancelled before it started stays in the examined range', () => {
  const { outcome, gitCalls } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      logByBase: {
        [OLD]: 'services/uts/migrations/0002_more.sql\0docs/readme.md\0',
      },
    },
    ghOptions: combineGh(
      { runsRows: [runsRow({ sha: MID, conclusion: 'cancelled' })] },
      verified(OLD, { id: '777' })
    ),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, OLD);
  assert.match(outcome.reason, /services\/uts\/migrations\/0002_more\.sql/);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'log'),
    LOG_ARGS(OLD)
  );
});

test('a run that failed before the migration job does not block a clean whole range', () => {
  const { outcome } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      logByBase: { [OLD]: 'docs/readme.md\0apps/web/src/page.tsx\0' },
    },
    ghOptions: combineGh(
      {
        runsRows: [runsRow({ sha: MID, conclusion: 'failure' })],
        jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobRow({ sha: MID, conclusion: 'failure' }) },
      },
      verified(OLD, { id: '777' })
    ),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, OLD);
});

test('a successful migration job in an overall-failed run is a verified base', () => {
  const { outcome } = evaluate({
    gitOptions: { logOutput: 'docs/readme.md\0' },
    ghOptions: verified(BEFORE, { conclusion: 'failure' }),
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
});

test('rerun: only the exact latest attempt can verify a base', () => {
  const { outcome, ghCalls } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      logByBase: { [OLD]: 'services/uts/scripts/migrate.ts\0' },
    },
    ghOptions: combineGh(
      {
        runsRows: [runsRow({ sha: MID, attempt: '2' })],
        jobsByRun: {
          [`${RUN_ID}:1`]: jobRow({ sha: MID }),
          [`${RUN_ID}:2`]: jobRow({ sha: MID, conclusion: 'failure' }),
        },
      },
      verified(OLD, { id: '777' })
    ),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, OLD);
  assert.ok(
    !ghCalls.some(args => args.some(arg => arg.includes(`/runs/${RUN_ID}/attempts/1/jobs`))),
    'the previous attempt is never queried'
  );
});

test('the candidate head itself is never its own base', () => {
  const { outcome, ghCalls } = evaluate({
    ghOptions: verified(HEAD),
  });
  assert.equal(outcome.runMigrate, true);
  assert.ok(!ghCalls.some(args => args.some(arg => arg.includes('/jobs'))));
});

test('a skipped migration job never verifies a base', () => {
  const { outcome } = evaluate({
    ghOptions: verified(BEFORE, {}, { conclusion: 'skipped' }),
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /verification required/);
});

test('non-ASCII, quoted, and newline-containing paths are parsed with -z delimiter', () => {
  const { outcome } = evaluate({
    gitOptions: { logOutput: 'docs/café "notes"\nline2.md\0docs/另一份.md\0' },
    ghOptions: verified(),
  });
  assert.equal(outcome.runMigrate, false);

  const changed = evaluate({
    gitOptions: { logOutput: 'docs/café "notes".md\0services/uts/migrations/0001_café "x".sql\0' },
    ghOptions: verified(),
  });
  assert.equal(changed.outcome.runMigrate, true);
  assert.match(changed.outcome.reason, /UTS migration input changed/);
});

test('missing or non-canonical runs never verify a base', () => {
  const cases = [
    { label: 'no runs', runsRows: [] },
    { label: 'in progress', runsRows: [runsRow({ status: 'in_progress', conclusion: '' })] },
    { label: 'not main branch', runsRows: [runsRow({ branch: 'feature' })] },
    { label: 'not push event', runsRows: [runsRow({ event: 'workflow_dispatch' })] },
    { label: 'different head sha', runsRows: [runsRow({ sha: OTHER })] },
    { label: 'wrong workflow id', runsRows: [runsRow({ workflowId: '123' })] },
    { label: 'wrong workflow path', runsRows: [runsRow({ path: '.github/workflows/other.yml' })] },
    { label: 'wrong repository', runsRows: [runsRow({ repository: 'Other/cloud' })] },
    { label: 'wrong head repository', runsRows: [runsRow({ headRepository: 'Fork/cloud' })] },
  ];
  for (const testCase of cases) {
    const { outcome } = evaluate({
      ghOptions: {
        runsRows: testCase.runsRows,
        jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobRow() },
      },
    });
    assert.equal(outcome.runMigrate, true, testCase.label);
    assert.match(outcome.reason, /verification required/, testCase.label);
  }
});

test('a run without exactly one completed successful migration receipt job never verifies a base', () => {
  const cases = [
    { label: 'no jobs', output: '' },
    { label: 'job failed', output: jobRow({ conclusion: 'failure' }) },
    { label: 'job skipped', output: jobRow({ conclusion: 'skipped' }) },
    { label: 'job cancelled', output: jobRow({ conclusion: 'cancelled' }) },
    { label: 'job neutral', output: jobRow({ conclusion: 'neutral' }) },
    { label: 'job timed out', output: jobRow({ conclusion: 'timed_out' }) },
    { label: 'job in progress', output: jobRow({ status: 'in_progress', conclusion: '' }) },
    { label: 'wrong job name', output: jobRow({ name: 'uts-migrations / build' }) },
    { label: 'job wrong head sha', output: jobRow({ sha: OTHER }) },
    { label: 'duplicate migrate jobs', output: jobRow() + jobRow() },
    {
      label: 'write job and noop receipt both succeeded',
      output: jobRow() + jobRow({ name: 'uts-migrations / noop' }),
    },
    {
      label: 'noop receipt succeeded while write job failed',
      output: jobRow({ conclusion: 'failure' }) + jobRow({ name: 'uts-migrations / noop' }),
    },
    {
      label: 'write job cancelled while noop receipt succeeded',
      output: jobRow({ conclusion: 'cancelled' }) + jobRow({ name: 'uts-migrations / noop' }),
    },
    {
      label: 'both receipt jobs skipped',
      output:
        jobRow({ conclusion: 'skipped' }) +
        jobRow({ name: 'uts-migrations / noop', conclusion: 'skipped' }),
    },
    {
      label: 'noop receipt failed',
      output: jobRow({ name: 'uts-migrations / noop', conclusion: 'failure' }),
    },
    {
      label: 'noop receipt in progress',
      output: jobRow({ name: 'uts-migrations / noop', status: 'in_progress', conclusion: '' }),
    },
    {
      label: 'noop receipt wrong head sha',
      output: jobRow({ name: 'uts-migrations / noop', sha: OTHER }),
    },
    {
      label: 'duplicate noop receipt jobs',
      output: jobRow({ name: 'uts-migrations / noop' }) + jobRow({ name: 'uts-migrations / noop' }),
    },
    { label: 'noop job without caller prefix', output: jobRow({ name: 'noop' }) },
  ];
  for (const testCase of cases) {
    const { outcome } = evaluate({
      ghOptions: {
        runsRows: [runsRow()],
        jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: testCase.output },
      },
    });
    assert.equal(outcome.runMigrate, true, testCase.label);
    assert.match(outcome.reason, /verification required/, testCase.label);
  }
});

test('a completed no-op receipt verifies a base while the write job is skipped', () => {
  const jobs = [
    jobRow({ name: 'uts-migrations / migrate', conclusion: 'skipped' }),
    jobRow({ name: 'uts-migrations / noop' }),
  ].join('');
  const { outcome } = evaluate({
    gitOptions: { logOutput: 'docs/readme.md\0' },
    ghOptions: {
      runsRows: [runsRow()],
      jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobs },
    },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
  assert.match(outcome.reason, /already migrated/);
});

test('a completed write receipt verifies a base while the no-op job is skipped', () => {
  const jobs = [jobRow(), jobRow({ name: 'uts-migrations / noop', conclusion: 'skipped' })].join(
    ''
  );
  const { outcome } = evaluate({
    gitOptions: { logOutput: 'docs/readme.md\0' },
    ghOptions: {
      runsRows: [runsRow()],
      jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobs },
    },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
});

test('gh api errors and malformed responses fail closed', () => {
  for (const [label, ghOptions] of [
    ['workflow lookup error', { throwOn: 'workflow' }],
    ['runs error', { throwOn: 'runs' }],
    ['jobs error', { ...verified(), throwOn: 'jobs' }],
    [
      'inactive workflow',
      { workflowOutput: `${WORKFLOW_ID}\t.github/workflows/ci.yml\tdisabled_manually\n` },
    ],
    [
      'wrong workflow path at lookup',
      { workflowOutput: `${WORKFLOW_ID}\t.github/workflows/other.yml\tactive\n` },
    ],
    ['malformed workflow row', { workflowOutput: 'bad\trow\n' }],
    ['malformed runs row', { runsRows: ['bad\trow\n'] }],
    ['non-numeric run id', { runsRows: [runsRow({ id: 'abc' })] }],
    ['non-numeric attempt', { runsRows: [runsRow({ attempt: 'x' })] }],
    ['unknown run conclusion', { runsRows: [runsRow({ conclusion: 'weird' })] }],
    ['unknown run status', { runsRows: [runsRow({ status: 'exploded', conclusion: '' })] }],
    [
      'malformed jobs row',
      { runsRows: [runsRow()], jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: 'only\tthree\n' } },
    ],
    [
      'incomplete jobs page (total exceeds returned rows)',
      {
        runsRows: [runsRow()],
        jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobRow() },
        jobsTotalByRun: { [`${RUN_ID}:${ATTEMPT}`]: 2 },
      },
    ],
    [
      'incomplete runs page (total exceeds returned rows)',
      {
        rawRunsPages: [`__total__\t2\n${runsRow()}`],
        jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobRow() },
      },
    ],
    ['empty runs response', { rawRunsPages: [''] }],
  ]) {
    const { outcome, gitCalls } = evaluate({ ghOptions });
    assert.equal(outcome.runMigrate, true, label);
    assert.match(outcome.reason, /verification required/, label);
    assert.ok(!gitCalls.some(args => args[0] === 'log'), label);
  }
});

test('a failing nearer lookup never falls back to an older verified base', () => {
  const cleanRange = {
    chain: [HEAD, MID, OLD],
    logByBase: { [OLD]: 'docs/readme.md\0', [MID]: 'docs/readme.md\0' },
  };
  const jobsThrow = evaluate({
    gitOptions: cleanRange,
    ghOptions: combineGh(
      { runsRows: [runsRow({ sha: MID, id: '555' })] },
      verified(OLD, { id: '777' }),
      { throwOnRunJobs: '555' }
    ),
    input: { beforeSha: MID },
  });
  assert.equal(jobsThrow.outcome.runMigrate, true);
  assert.match(jobsThrow.outcome.reason, /indeterminate; verification required/);
  assert.ok(!jobsThrow.gitCalls.some(args => args[0] === 'log'));

  const malformedJobs = evaluate({
    gitOptions: cleanRange,
    ghOptions: combineGh(
      {
        runsRows: [runsRow({ sha: MID, id: '555' })],
        jobsByRun: { [`555:${ATTEMPT}`]: 'only\tthree\n' },
      },
      verified(OLD, { id: '777' })
    ),
    input: { beforeSha: MID },
  });
  assert.equal(malformedJobs.outcome.runMigrate, true);
  assert.match(malformedJobs.outcome.reason, /indeterminate; verification required/);
});

test('paginated candidate runs: a later matching run with a successful job verifies the base', () => {
  const secondRunId = '789';
  const secondAttempt = '2';
  const { outcome, ghCalls } = evaluate({
    ghOptions: {
      runsRows: [runsRow(), runsRow({ id: secondRunId, attempt: secondAttempt })],
      jobsByRun: {
        [`${RUN_ID}:${ATTEMPT}`]: jobRow({ conclusion: 'failure' }),
        [`${secondRunId}:${secondAttempt}`]: jobRow(),
      },
    },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
  const jobQueries = ghCalls.filter(args => args.some(arg => arg.includes('/jobs')));
  assert.equal(jobQueries.length, 2);
});

test('the run listing is bounded to three pages and jobs are read only for indexed ancestors', () => {
  const filler = Array.from({ length: 250 }, (_, index) =>
    runsRow({ id: String(10_000 + index), sha: (index + 4096).toString(16).padStart(40, '0') })
  );
  const { outcome, ghCalls } = evaluate({
    gitOptions: { chain: [HEAD, BEFORE, OLD], logOutput: 'docs/readme.md\0' },
    ghOptions: combineGh({ runsRows: filler }, verified(BEFORE)),
    input: { beforeSha: BEFORE },
  });
  assert.equal(outcome.runMigrate, false);
  const pageCalls = ghCalls.filter(args => args.some(arg => arg.endsWith('/runs')));
  assert.equal(pageCalls.length, 3);
  const jobCalls = ghCalls.filter(args => args.some(arg => arg.includes('/jobs')));
  assert.equal(jobCalls.length, 1, 'jobs are read only for the nearest indexed ancestor');
});

test('cumulative lookup latency stops at the total deadline with verification required', () => {
  const mids = Array.from({ length: 8 }, (_, index) =>
    (index + 8192).toString(16).padStart(40, '0')
  );
  const parts = mids.map((sha, index) => ({
    runsRows: [runsRow({ sha, id: String(20_000 + index), conclusion: 'failure' })],
    jobsByRun: {
      [`${20_000 + index}:${ATTEMPT}`]: jobRow({ sha, conclusion: 'failure' }),
    },
  }));
  const { outcome, ghCalls, clock } = evaluate({
    gitOptions: { chain: [HEAD, ...mids, OLD], logOutput: 'docs/readme.md\0' },
    ghOptions: combineGh(...parts, verified(OLD, { id: '777' }), { latencyMs: 10_000 }),
    input: { beforeSha: mids[0] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  assert.ok(clock.t <= LOOKUP_DEADLINE_MS, `clock ${clock.t} must stay within the deadline`);
  assert.ok(
    !ghCalls.some(args => args.some(arg => arg.includes('/runs/777/'))),
    'the verified older base is never reached once the deadline is spent'
  );
});

test('a single lookup exceeding the per-call timeout fails closed', () => {
  const { outcome, ghCalls } = evaluate({
    ghOptions: { ...verified(), latencyMs: 25_000 },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  assert.equal(ghCalls.length, 1);
});

test('the ancestor search is bounded and never truncates the examined range to an unverified base', () => {
  const chain = Array.from({ length: MAX_BASE_SEARCH_ANCESTORS + 12 }, (_, index) =>
    (index + 1).toString(16).padStart(40, '0')
  );
  const beyondBound = chain[MAX_BASE_SEARCH_ANCESTORS + 5];
  const { outcome, gitCalls, ghCalls } = evaluate({
    gitOptions: { chain },
    ghOptions: verified(beyondBound),
    input: { beforeSha: chain[1], headSha: chain[0] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /verification required/);
  assert.ok(!gitCalls.some(args => args[0] === 'log'));
  const jobQueries = ghCalls.filter(args => args.some(arg => arg.includes('/jobs')));
  assert.equal(jobQueries.length, 0, 'the beyond-bound ancestor is never examined');
});

test('a verified base far behind the candidate examines the whole first-parent range', () => {
  const chain = Array.from({ length: 60 }, (_, index) =>
    (index + 16).toString(16).padStart(40, '0')
  );
  const base = chain[50];
  const { outcome, gitCalls } = evaluate({
    gitOptions: {
      chain,
      logByBase: { [base]: 'packages/sts-contracts/src/index.ts\0' },
    },
    ghOptions: verified(base),
    input: { beforeSha: chain[1], headSha: chain[0] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, base);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'log'),
    [
      'log',
      '-z',
      '--first-parent',
      '-m',
      '--no-renames',
      '--name-only',
      '--format=',
      `${base}..${chain[0]}`,
    ]
  );
});

function initRepo(dir) {
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git(['init', '--initial-branch=main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'Fixture']);
  return git;
}

function commitFile(git, dir, path, contents, message) {
  const absolute = join(dir, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
  git(['add', path]);
  git(['commit', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

test('real git: only first-parent ancestors can become the base', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uts-migration-range-'));
  try {
    const git = initRepo(dir);
    const base = commitFile(git, dir, 'a.txt', 'a\n', 'base');
    git(['switch', '-c', 'side']);
    const side = commitFile(git, dir, 'side.txt', 'side\n', 'side');
    git(['switch', 'main']);
    commitFile(git, dir, 'b.txt', 'b\n', 'main work');
    git(['merge', '--no-ff', '-m', 'merge side', 'side']);
    const head = git(['rev-parse', 'HEAD']);
    const before = git(['rev-parse', 'HEAD^']);

    const { gh } = makeGh(
      combineGh(
        {
          runsRows: [runsRow({ sha: side })],
          jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobRow({ sha: side }) },
        },
        verified(base, { id: '777' })
      )
    );
    const outcome = checkUtsMigrationsNeeded(
      baseInput({ beforeSha: before, headSha: head, cwd: dir }),
      { gh }
    );
    assert.equal(outcome.runMigrate, false);
    assert.equal(outcome.baseSha, base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real git: a migration added and then reverted inside the range runs the launcher', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uts-migration-revert-'));
  try {
    const git = initRepo(dir);
    const base = commitFile(git, dir, 'a.txt', 'a\n', 'base');
    const mid = commitFile(git, dir, 'services/uts/drizzle/0001_m.sql', 'select 1;\n', 'migration');
    git(['revert', '--no-edit', 'HEAD']);
    const head = git(['rev-parse', 'HEAD']);

    const variants = [
      [
        'B still in progress',
        combineGh(
          { runsRows: [runsRow({ sha: mid, id: '555', status: 'in_progress', conclusion: '' })] },
          verified(base, { id: '777' })
        ),
      ],
      [
        'B failed after applying',
        combineGh(
          {
            runsRows: [runsRow({ sha: mid, id: '555', conclusion: 'failure' })],
            jobsByRun: { [`555:${ATTEMPT}`]: jobRow({ sha: mid, conclusion: 'failure' }) },
          },
          verified(base, { id: '777' })
        ),
      ],
      ['only A verified, no B run at all', verified(base, { id: '777' })],
    ];
    for (const [label, ghOptions] of variants) {
      const { gh } = makeGh(ghOptions);
      const outcome = checkUtsMigrationsNeeded(
        baseInput({ beforeSha: mid, headSha: head, cwd: dir }),
        { gh }
      );
      assert.equal(outcome.runMigrate, true, label);
      assert.equal(outcome.baseSha, base, label);
      assert.match(outcome.reason, /services\/uts\/drizzle\/0001_m\.sql/, label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fillerRuns(count, startId = 30_000) {
  return Array.from({ length: count }, (_, index) =>
    runsRow({ id: String(startId + index), sha: (index + 4096).toString(16).padStart(40, '0') })
  );
}

test('a jobs listing missing its final page never establishes uniqueness', () => {
  const unrelated = Array.from({ length: 99 }, (_, index) => jobRow({ name: `job-${index}` })).join(
    ''
  );
  const { outcome, gitCalls } = evaluate({
    ghOptions: {
      runsRows: [runsRow()],
      rawJobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: `__total__\t101\n${jobRow()}${unrelated}` },
    },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  assert.ok(!gitCalls.some(args => args[0] === 'log'));
});

test('run pages with disagreeing totals are indeterminate', () => {
  const pageOne = `__total__\t101\n${fillerRuns(99).join('')}${runsRow()}`;
  const { outcome, ghCalls } = evaluate({
    ghOptions: {
      rawRunsPages: [pageOne, '__total__\t100\n'],
      jobsByRun: { [`${RUN_ID}:${ATTEMPT}`]: jobRow() },
    },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  assert.ok(!ghCalls.some(args => args.some(arg => arg.includes('/jobs'))));

  const grown = evaluate({
    ghOptions: {
      rawRunsPages: [
        `__total__\t200\n${fillerRuns(100, 30_000).join('')}`,
        `__total__\t250\n${fillerRuns(100, 40_000).join('')}`,
      ],
    },
  });
  assert.equal(grown.outcome.runMigrate, true);
  assert.match(grown.outcome.reason, /indeterminate; verification required/);
});

test('conflicting attempts for one run id across pages are indeterminate', () => {
  const { outcome, ghCalls } = evaluate({
    ghOptions: {
      runsRows: [
        ...fillerRuns(99),
        runsRow({ attempt: '1' }),
        runsRow({ attempt: '2', status: 'in_progress', conclusion: '' }),
      ],
      jobsByRun: { [`${RUN_ID}:1`]: jobRow() },
    },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  assert.ok(!ghCalls.some(args => args.some(arg => arg.includes('/jobs'))));
});

test('a startup_failure run is a known conclusion that never verifies a base', () => {
  const { outcome } = evaluate({
    gitOptions: { logOutput: 'docs/readme.md\0' },
    ghOptions: combineGh(
      { runsRows: [runsRow({ sha: OTHER, id: '4242', conclusion: 'startup_failure' })] },
      verified()
    ),
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
});

test('a base outside the 300-run listing window is not found', () => {
  const { outcome, ghCalls } = evaluate({
    gitOptions: { logOutput: 'docs/readme.md\0' },
    ghOptions: combineGh({ runsRows: fillerRuns(350) }, verified()),
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /newest 300 canonical main-push runs/);
  assert.equal(ghCalls.filter(args => args.some(arg => arg.endsWith('/runs'))).length, 3);
  assert.ok(!ghCalls.some(args => args.some(arg => arg.includes('/jobs'))));
});

test('the job lookup cap stops before a verified base behind 41 failed runs', () => {
  const mids = Array.from({ length: 41 }, (_, index) =>
    (index + 8192).toString(16).padStart(40, '0')
  );
  const parts = mids.map((sha, index) => ({
    runsRows: [runsRow({ sha, id: String(20_000 + index), conclusion: 'failure' })],
    jobsByRun: { [`${20_000 + index}:${ATTEMPT}`]: jobRow({ sha, conclusion: 'failure' }) },
  }));
  const { outcome, ghCalls } = evaluate({
    gitOptions: { chain: [HEAD, ...mids, OLD], logOutput: 'docs/readme.md\0' },
    ghOptions: combineGh(...parts, verified(OLD, { id: '777' })),
    input: { beforeSha: mids[0] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  assert.equal(ghCalls.filter(args => args.some(arg => arg.includes('/jobs'))).length, 40);
});

test('evidence arriving exactly at the deadline is rejected before accepting a base', () => {
  const { outcome } = evaluate({
    ghOptions: { ...verified(), latencyMs: 20_000 },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
});

test('in-search git calls are clamped to the remaining evidence budget', () => {
  const { outcome, gitCalls, gitTimeouts } = evaluate({
    gitOptions: { latencyMs: 25_000 },
    ghOptions: { ...verified(), latencyMs: 20_000 },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /indeterminate; verification required/);
  const revListIndex = gitCalls.findIndex(args => args[0] === 'rev-list');
  assert.ok(revListIndex >= 0);
  assert.equal(gitTimeouts[revListIndex], 20_000);
});

test('an invalid HEAD_SHA is never echoed in the result', () => {
  for (const input of [
    { headSha: 'bad\nvalue with spaces' },
    { headSha: 'not-a-sha' },
    { headSha: 'bad\nvalue', eventName: 'workflow_dispatch' },
  ]) {
    const { outcome } = evaluate({ input });
    assert.equal(outcome.runMigrate, true, JSON.stringify(input));
    assert.equal(outcome.headSha, '', JSON.stringify(input));
  }
});

test('CLI prints GITHUB_OUTPUT-compatible lines and fails closed without github context', () => {
  const script = fileURLToPath(new URL('./check-uts-migrations-needed.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  });
  const lines = output.trim().split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], 'run_migrate=true');
  assert.match(lines[1], /^reason=\S/);
  assert.equal(lines[2], 'base_sha=');
  assert.equal(lines[3], 'head_sha=');
  assert.equal(
    sanitizeOutputValue('  bad\nreason\twith\r\nnewlines  '),
    'bad reason with newlines'
  );
});

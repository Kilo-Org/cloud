import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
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
  diffOutput = '',
  diffByBase = {},
  diffThrows = false,
  shallow = false,
  fetchSucceeds = true,
  revListThrows = false,
} = {}) {
  const commits = new Set(resolvable ?? chain);
  let visible = [...(visibleChain ?? chain)];
  let deepened = false;
  const calls = [];
  function git(args) {
    calls.push(args);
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
    if (args[0] === 'diff') {
      if (diffThrows) throw new Error('diff failed');
      const base = args[4];
      return base in diffByBase ? diffByBase[base] : diffOutput;
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  }
  return { git, calls };
}

function makeGh({
  runsOutput = '',
  runsBySha = {},
  jobsOutputs = {},
  workflowOutput = `${WORKFLOW_ID}\t.github/workflows/ci.yml\tactive\n`,
  throwOn = null,
} = {}) {
  const calls = [];
  function gh(args) {
    calls.push(args);
    const endpoint = args.find(arg => arg.startsWith('repos/')) ?? '';
    if (endpoint.endsWith('/actions/workflows/ci.yml')) {
      if (throwOn === 'workflow') throw new Error('gh workflow failed');
      return workflowOutput;
    }
    if (endpoint.endsWith('/runs')) {
      if (throwOn === 'runs') throw new Error('gh runs failed');
      const shaArg = args.find(arg => arg.startsWith('head_sha='));
      const sha = shaArg ? shaArg.slice('head_sha='.length) : '';
      return sha in runsBySha ? runsBySha[sha] : runsOutput;
    }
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

function verifiedGh(sha = BEFORE, rowOverrides = {}, jobOverrides = {}) {
  return {
    runsBySha: { [sha]: runsRow({ sha, ...rowOverrides }) },
    jobsOutputs: {
      [`${rowOverrides.id ?? RUN_ID}:${rowOverrides.attempt ?? ATTEMPT}`]: jobRow({
        sha,
        ...jobOverrides,
      }),
    },
  };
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

test('HEAD_SHA must resolve locally', () => {
  const { outcome, gitCalls } = evaluate({
    gitOptions: { resolvable: [BEFORE] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /HEAD_SHA is not resolvable/);
  assert.ok(!gitCalls.some(args => args[0] === 'diff'));
});

test('unavailable first-parent history fails closed', () => {
  const { outcome } = evaluate({
    gitOptions: { revListThrows: true },
    ghOptions: verifiedGh(),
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
      diffByBase: { [OLD]: 'docs/readme.md\0' },
    },
    ghOptions: verifiedGh(OLD),
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, OLD);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'fetch'),
    ['fetch', `--depth=${MAX_BASE_SEARCH_ANCESTORS + 1}`, 'origin', HEAD]
  );
});

test('diff failure fails closed', () => {
  const { outcome } = evaluate({
    gitOptions: { diffThrows: true },
    ghOptions: verifiedGh(),
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, BEFORE);
  assert.match(outcome.reason, /Could not diff/);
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
      gitOptions: { diffOutput: `docs/readme.md\0${path}\0` },
      ghOptions: verifiedGh(),
    });
    assert.equal(outcome.runMigrate, true, path);
    assert.equal(outcome.baseSha, BEFORE, path);
    assert.match(outcome.reason, /UTS migration input changed/, path);
    assert.deepEqual(
      gitCalls.find(args => args[0] === 'diff'),
      ['diff', '-z', '--no-renames', '--name-only', BEFORE, HEAD],
      path
    );
  }
});

test('consecutive pushes: unrelated edit with the immediate parent verified skips migration', () => {
  const { outcome, gitCalls, ghCalls } = evaluate({
    gitOptions: { diffOutput: 'apps/web/src/page.tsx\0docs/readme.md\0' },
    ghOptions: verifiedGh(),
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
  assert.equal(outcome.headSha, HEAD);

  assert.deepEqual(
    gitCalls.find(args => args[0] === 'diff'),
    ['diff', '-z', '--no-renames', '--name-only', BEFORE, HEAD]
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
    `head_sha=${BEFORE}`,
    '--paginate',
  ]) {
    assert.ok(runsCall.includes(expected), `runs query must include ${expected}`);
  }
  assert.ok(
    !runsCall.includes('status=success'),
    'runs query must rely on local validation, not the lagging status index'
  );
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
      diffByBase: {
        [MID]: 'docs/readme.md\0',
        [OLD]: 'services/uts/migrations/0002_more.sql\0docs/readme.md\0',
      },
    },
    ghOptions: {
      runsBySha: {
        [MID]: runsRow({ sha: MID, conclusion: 'cancelled' }),
        [OLD]: runsRow({ sha: OLD }),
      },
      jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: jobRow({ sha: OLD }) },
    },
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, OLD);
  assert.match(outcome.reason, /services\/uts\/migrations\/0002_more\.sql/);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'diff'),
    ['diff', '-z', '--no-renames', '--name-only', OLD, HEAD]
  );
});

test('a run that failed before the migration job does not block a clean whole range', () => {
  const { outcome } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      diffByBase: { [OLD]: 'docs/readme.md\0apps/web/src/page.tsx\0' },
    },
    ghOptions: {
      runsBySha: {
        [MID]: runsRow({ sha: MID, conclusion: 'failure' }),
        [OLD]: runsRow({ sha: OLD, id: '777' }),
      },
      jobsOutputs: {
        [`${RUN_ID}:${ATTEMPT}`]: jobRow({ sha: MID, conclusion: 'failure' }),
        [`777:${ATTEMPT}`]: jobRow({ sha: OLD }),
      },
    },
    input: { beforeSha: MID },
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, OLD);
});

test('a successful migration job in an overall-failed run is a verified base', () => {
  const { outcome } = evaluate({
    gitOptions: { diffOutput: 'docs/readme.md\0' },
    ghOptions: verifiedGh(BEFORE, { conclusion: 'failure' }),
  });
  assert.equal(outcome.runMigrate, false);
  assert.equal(outcome.baseSha, BEFORE);
});

test('rerun: only the exact latest attempt can verify a base', () => {
  const { outcome, ghCalls } = evaluate({
    gitOptions: {
      chain: [HEAD, MID, OLD],
      diffByBase: { [OLD]: 'services/uts/scripts/migrate.ts\0' },
    },
    ghOptions: {
      runsBySha: {
        [MID]: runsRow({ sha: MID, attempt: '2' }),
        [OLD]: runsRow({ sha: OLD, id: '777' }),
      },
      jobsOutputs: {
        [`${RUN_ID}:1`]: jobRow({ sha: MID }),
        [`${RUN_ID}:2`]: jobRow({ sha: MID, conclusion: 'failure' }),
        [`777:${ATTEMPT}`]: jobRow({ sha: OLD }),
      },
    },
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
    ghOptions: {
      runsBySha: { [HEAD]: runsRow({ sha: HEAD }) },
      jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: jobRow({ sha: HEAD }) },
    },
  });
  assert.equal(outcome.runMigrate, true);
  assert.ok(!ghCalls.some(args => args.includes(`head_sha=${HEAD}`)));
});

test('a skipped migration job never verifies a base', () => {
  const { outcome } = evaluate({
    ghOptions: verifiedGh(BEFORE, {}, { conclusion: 'skipped' }),
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /verification required/);
});

test('non-ASCII, quoted, and newline-containing paths are parsed with -z delimiter', () => {
  const { outcome } = evaluate({
    gitOptions: { diffOutput: 'docs/café "notes"\nline2.md\0docs/另一份.md\0' },
    ghOptions: verifiedGh(),
  });
  assert.equal(outcome.runMigrate, false);

  const changed = evaluate({
    gitOptions: { diffOutput: 'docs/café "notes".md\0services/uts/migrations/0001_café "x".sql\0' },
    ghOptions: verifiedGh(),
  });
  assert.equal(changed.outcome.runMigrate, true);
  assert.match(changed.outcome.reason, /UTS migration input changed/);
});

test('missing or non-canonical runs never verify a base', () => {
  const cases = [
    { label: 'no runs', runsBySha: {} },
    {
      label: 'in progress',
      runsBySha: { [BEFORE]: runsRow({ status: 'in_progress', conclusion: '' }) },
    },
    { label: 'not main branch', runsBySha: { [BEFORE]: runsRow({ branch: 'feature' }) } },
    { label: 'not push event', runsBySha: { [BEFORE]: runsRow({ event: 'workflow_dispatch' }) } },
    { label: 'different head sha', runsBySha: { [BEFORE]: runsRow({ sha: OTHER }) } },
    { label: 'wrong workflow id', runsBySha: { [BEFORE]: runsRow({ workflowId: '123' }) } },
    {
      label: 'wrong workflow path',
      runsBySha: { [BEFORE]: runsRow({ path: '.github/workflows/other.yml' }) },
    },
    { label: 'wrong repository', runsBySha: { [BEFORE]: runsRow({ repository: 'Other/cloud' }) } },
    {
      label: 'wrong head repository',
      runsBySha: { [BEFORE]: runsRow({ headRepository: 'Fork/cloud' }) },
    },
    { label: 'non-numeric run id', runsBySha: { [BEFORE]: runsRow({ id: 'abc' }) } },
    { label: 'non-numeric attempt', runsBySha: { [BEFORE]: runsRow({ attempt: 'x' }) } },
  ];
  for (const testCase of cases) {
    const { outcome } = evaluate({
      ghOptions: {
        runsBySha: testCase.runsBySha,
        jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: jobRow(), [`abc:x`]: jobRow() },
      },
    });
    assert.equal(outcome.runMigrate, true, testCase.label);
    assert.match(outcome.reason, /verification required/, testCase.label);
  }
});

test('a run without exactly one completed successful migrate job never verifies a base', () => {
  const cases = [
    { label: 'no jobs', output: '' },
    { label: 'job failed', output: jobRow({ conclusion: 'failure' }) },
    { label: 'job in progress', output: jobRow({ status: 'in_progress' }) },
    { label: 'wrong job name', output: jobRow({ name: 'uts-migrations / build' }) },
    { label: 'job wrong head sha', output: jobRow({ sha: OTHER }) },
    { label: 'duplicate migrate jobs', output: jobRow() + jobRow() },
  ];
  for (const testCase of cases) {
    const { outcome } = evaluate({
      ghOptions: {
        runsBySha: { [BEFORE]: runsRow() },
        jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: testCase.output },
      },
    });
    assert.equal(outcome.runMigrate, true, testCase.label);
    assert.match(outcome.reason, /verification required/, testCase.label);
  }
});

test('gh api errors and malformed responses fail closed', () => {
  for (const [label, ghOptions] of [
    ['workflow lookup error', { throwOn: 'workflow' }],
    ['runs error', { throwOn: 'runs' }],
    ['jobs error', { ...verifiedGh(), throwOn: 'jobs' }],
    [
      'inactive workflow',
      { workflowOutput: `${WORKFLOW_ID}\t.github/workflows/ci.yml\tdisabled_manually\n` },
    ],
    [
      'wrong workflow path at lookup',
      { workflowOutput: `${WORKFLOW_ID}\t.github/workflows/other.yml\tactive\n` },
    ],
    ['malformed workflow row', { workflowOutput: 'bad\trow\n' }],
    ['malformed runs row', { runsBySha: { [BEFORE]: 'bad\trow\n' } }],
    [
      'malformed jobs row',
      {
        runsBySha: { [BEFORE]: runsRow() },
        jobsOutputs: { [`${RUN_ID}:${ATTEMPT}`]: 'only\tthree\n' },
      },
    ],
  ]) {
    const { outcome, gitCalls } = evaluate({ ghOptions });
    assert.equal(outcome.runMigrate, true, label);
    assert.match(outcome.reason, /verification required/, label);
    assert.ok(!gitCalls.some(args => args[0] === 'diff'), label);
  }
});

test('paginated candidate runs: a later matching run with a successful job verifies the base', () => {
  const secondRunId = '789';
  const secondAttempt = '2';
  const { outcome, ghCalls } = evaluate({
    ghOptions: {
      runsBySha: {
        [BEFORE]: runsRow() + runsRow({ id: secondRunId, attempt: secondAttempt }),
      },
      jobsOutputs: {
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

test('the search is bounded and never truncates the examined range to an unverified base', () => {
  const chain = Array.from({ length: MAX_BASE_SEARCH_ANCESTORS + 12 }, (_, index) =>
    (index + 1).toString(16).padStart(40, '0')
  );
  const beyondBound = chain[MAX_BASE_SEARCH_ANCESTORS + 5];
  const { outcome, gitCalls, ghCalls } = evaluate({
    gitOptions: { chain },
    ghOptions: verifiedGh(beyondBound),
    input: { beforeSha: chain[1], headSha: chain[0] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.match(outcome.reason, /verification required/);
  assert.ok(!gitCalls.some(args => args[0] === 'diff'));
  const runsQueries = ghCalls.filter(args => args.some(arg => arg.endsWith('/runs')));
  assert.equal(runsQueries.length, MAX_BASE_SEARCH_ANCESTORS);
});

test('a verified base far behind the candidate examines the whole first-parent range', () => {
  const chain = Array.from({ length: 60 }, (_, index) =>
    (index + 16).toString(16).padStart(40, '0')
  );
  const base = chain[50];
  const { outcome, gitCalls } = evaluate({
    gitOptions: {
      chain,
      diffByBase: { [base]: 'packages/sts-contracts/src/index.ts\0' },
    },
    ghOptions: verifiedGh(base),
    input: { beforeSha: chain[1], headSha: chain[0] },
  });
  assert.equal(outcome.runMigrate, true);
  assert.equal(outcome.baseSha, base);
  assert.deepEqual(
    gitCalls.find(args => args[0] === 'diff'),
    ['diff', '-z', '--no-renames', '--name-only', base, chain[0]]
  );
});

test('real git: only first-parent ancestors can become the base', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uts-migration-range-'));
  try {
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git(['init', '--initial-branch=main']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['config', 'user.name', 'Fixture']);
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    git(['switch', '-c', 'side']);
    writeFileSync(join(dir, 'side.txt'), 'side\n');
    git(['add', 'side.txt']);
    git(['commit', '-m', 'side']);
    const side = git(['rev-parse', 'HEAD']);
    git(['switch', 'main']);
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git(['add', 'b.txt']);
    git(['commit', '-m', 'main work']);
    git(['merge', '--no-ff', '-m', 'merge side', 'side']);
    const head = git(['rev-parse', 'HEAD']);
    const before = git(['rev-parse', 'HEAD^']);

    const { gh } = makeGh({
      runsBySha: {
        [side]: runsRow({ sha: side }),
        [base]: runsRow({ sha: base, id: '777' }),
      },
      jobsOutputs: {
        [`${RUN_ID}:${ATTEMPT}`]: jobRow({ sha: side }),
        [`777:${ATTEMPT}`]: jobRow({ sha: base }),
      },
    });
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

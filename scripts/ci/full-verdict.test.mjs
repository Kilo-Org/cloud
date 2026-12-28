import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchAttemptJobs,
  formatVerdictRecord,
  formatVerdictSummary,
  parseCloudAgentTerminalLines,
  reconcileFullRun,
} from './full-verdict.mjs';

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const CANDIDATE = {
  repo: 'Kilo-Org/cloud',
  runId: '4242',
  runAttempt: '1',
  headSha: SHA,
  tree: TREE,
};

let nextJobId = 1;
function job(name, conclusion = 'success', steps = []) {
  return {
    id: nextJobId++,
    name,
    status: 'completed',
    conclusion,
    steps: steps.map(([stepName, stepConclusion = 'success'], index) => ({
      name: stepName,
      status: 'completed',
      conclusion: stepConclusion,
      number: index + 1,
    })),
  };
}

function recordLog({
  job: recordJob,
  shard,
  project,
  runner,
  commandId,
  rows,
  omitTrailer = false,
  sha = SHA,
  tree = TREE,
}) {
  const command = `ctest-${commandId}`;
  const header = {
    schema: 'ci-execution-record-batch-v1',
    repo: 'Kilo-Org/cloud',
    workflow: 'CI',
    event: 'merge_group',
    runId: CANDIDATE.runId,
    runAttempt: CANDIDATE.runAttempt,
    job: recordJob,
    shard,
    commandId,
    testedSha: sha,
    tree,
    runner,
    project,
    profile: {
      runtime: 'node',
      configuration: 'default',
      toolchain: 'node',
      cache: 'unknown',
      fixture: 'none',
    },
    command,
  };
  const lines = [`[execution-record] ${JSON.stringify(header)}`];
  for (const row of rows) lines.push(`[execution-record] ${JSON.stringify({ command, ...row })}`);
  if (!omitTrailer) {
    const { schema: _schema, ...identity } = header;
    lines.push(
      `[execution-record] ${JSON.stringify({ schema: 'ci-execution-record-trailer-v1', ...identity, rows: rows.length, truncated: false, droppedRows: 0 })}`
    );
  }
  return lines.join('\n');
}
const passedFile = file => ({
  file,
  variant: 'default',
  attempt: 1,
  status: 'passed',
  durationMs: 5,
  commandDurationMs: 50,
  failureFingerprint: null,
  recovery: 'none',
});
function webLog(shard, overrides = {}) {
  return recordLog({
    job: 'web-test',
    shard: String(shard),
    project: 'apps/web',
    runner: 'jest',
    commandId: `web-test:apps/web:${shard}:attempt1`,
    rows: [passedFile(`apps/web/src/file-${shard}.test.ts`)],
    ...overrides,
  });
}
function scriptLog(shard, names, overrides = {}) {
  const lines = [];
  for (const name of names) {
    lines.push(
      recordLog({
        job: 'test-scripts',
        shard,
        project: 'scripts',
        runner: 'script',
        commandId: name,
        rows: [
          {
            file: null,
            variant: 'named-command',
            attempt: 1,
            status: 'passed',
            durationMs: null,
            commandDurationMs: 10,
            failureFingerprint: null,
            recovery: 'none',
          },
        ],
        ...overrides,
      })
    );
  }
  return lines.join('\n');
}

function miniInventory(families, cloudAgentRows = []) {
  return { families, cloudAgentRows };
}
function observe({ inventory, jobs, logs = {}, scriptCommands = {}, candidate = CANDIDATE }) {
  return reconcileFullRun({ candidate, inventory, jobs, logs, scriptCommands });
}

test('complete-green requires every identity proven once', () => {
  nextJobId = 1;
  const inventory = miniInventory(
    {
      dedicated: ['format-check'],
      typecheck: ['web'],
      lint: ['packages'],
      web: ['web-shard-1'],
      scripts: ['test-scripts-1/2'],
      db: ['worker-utils'],
      uts: ['migration-gate'],
      mobile: ['mobile-lint'],
      extension: ['verify', 'build-firefox'],
    },
    ['other']
  );
  const format = job('format-check');
  const tc = job('typecheck (web)');
  const lintJob = job('lint (packages)');
  const web = job('web-test (1/1)');
  const scripts = job('test-scripts (1/2)');
  const db = job('test-scripts-db (worker-utils)', 'success', [
    ['Run worker-utils membership Postgres tests'],
  ]);
  const uts = job('uts-postgres (migration-gate)', 'success', [
    ['Exercise the UTS migration gate over local TLS'],
  ]);
  const mobile = job('mobile-lint');
  const verify = job('verify', 'success', [
    ['Build (Firefox MV3)'],
    ['Verify (typecheck, lint, unit tests)'],
  ]);
  const agent = job('cloud-agent-next (other)');
  const jobs = [
    format,
    tc,
    lintJob,
    web,
    scripts,
    db,
    uts,
    mobile,
    verify,
    agent,
    job('changes'),
    job('test'),
  ];
  const verdict = observe({
    inventory,
    jobs,
    logs: {
      [web.id]: { available: true, text: webLog(1) },
      [scripts.id]: { available: true, text: scriptLog('1/2', ['cmd-a', 'cmd-b']) },
      [agent.id]: { available: true, text: 'Cloud Agent logical part other: passed\n' },
    },
    scriptCommands: { '1/2': ['cmd-a', 'cmd-b'] },
  });
  assert.equal(verdict.verdict, 'complete-green');
  assert.equal(verdict.shadowOnly, true);
  assert.equal(verdict.totals.expected, 11);
  assert.equal(verdict.totals.proven, 11);
  assert.match(formatVerdictRecord(verdict), /^full-shadow-verdict \{/);
  assert.match(formatVerdictSummary(verdict), /complete-green/);
});

test('packed cloud agent pair with one terminal line missing is not green', () => {
  nextJobId = 100;
  const inventory = miniInventory({ 'cloud-agent': ['unit-1', 'unit-2'] }, ['unit-1+unit-2']);
  const agent = job('cloud-agent-next (unit-1+unit-2)');
  const verdict = observe({
    inventory,
    jobs: [agent],
    logs: { [agent.id]: { available: true, text: 'Cloud Agent logical part unit-1: passed\n' } },
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.equal(verdict.totals.proven, 1);
  assert.equal(verdict.totals.unproven, 1);
  assert.match(verdict.samples.unproven.items.join(','), /unit-2/);
});

test('cloud agent terminal line parser distinguishes passed failed cancelled', () => {
  const parts = parseCloudAgentTerminalLines(
    'x Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: failed (exit 3)\nCloud Agent logical part other: cancelled (SIGTERM)\nnoise'
  );
  assert.deepEqual(parts.get('unit-1'), ['passed']);
  assert.deepEqual(parts.get('unit-2'), ['failed']);
  assert.deepEqual(parts.get('other'), ['cancelled']);
});

test('web shard with truncated record set is not green', () => {
  nextJobId = 200;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const web = job('web-test (1/1)');
  const verdict = observe({
    inventory,
    jobs: [web],
    logs: { [web.id]: { available: true, text: webLog(1, { omitTrailer: true }) } },
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.equal(verdict.totals.unproven, 1);
});

test('web shard with a failed record is red even when the job failed', () => {
  nextJobId = 300;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const web = job('web-test (1/1)', 'failure', [['Run web tests', 'failure']]);
  const verdict = observe({
    inventory,
    jobs: [web],
    logs: {
      [web.id]: {
        available: true,
        text: webLog(1, {
          rows: [
            {
              ...passedFile('apps/web/src/x.test.ts'),
              status: 'failed',
              failureFingerprint: 'c'.repeat(64),
            },
          ],
        }),
      },
    },
  });
  assert.equal(verdict.verdict, 'red');
});

test('a shard with one wholly skipped file and passed files still proves', () => {
  nextJobId = 350;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const web = job('web-test (1/1)');
  const verdict = observe({
    inventory,
    jobs: [web],
    logs: {
      [web.id]: {
        available: true,
        text: webLog(1, {
          rows: [
            passedFile('apps/web/src/a.test.ts'),
            { ...passedFile('apps/web/src/b.test.ts'), status: 'skipped' },
          ],
        }),
      },
    },
  });
  assert.equal(verdict.verdict, 'complete-green');
  const web2 = job('web-test (1/1)');
  const allSkipped = observe({
    inventory,
    jobs: [web2],
    logs: {
      [web2.id]: {
        available: true,
        text: webLog(1, { rows: [{ ...passedFile('apps/web/src/b.test.ts'), status: 'skipped' }] }),
      },
    },
  });
  assert.equal(allSkipped.verdict, 'incomplete');
  assert.match(allSkipped.samples.unproven.items.join(','), /records-no-executed-assertions/);
});

test('web records for another tree are inconclusive, not green or red', () => {
  nextJobId = 400;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const web = job('web-test (1/1)');
  const verdict = observe({
    inventory,
    jobs: [web],
    logs: { [web.id]: { available: true, text: webLog(1, { tree: 'd'.repeat(40) }) } },
  });
  assert.equal(verdict.verdict, 'inconclusive');
  assert.match(verdict.samples.inconclusive.items.join(','), /record-tree-mismatch/);
});

test('skipped and neutral jobs give no coverage', () => {
  nextJobId = 500;
  const inventory = miniInventory({ dedicated: ['format-check', 'repo-guards'] });
  const verdict = observe({
    inventory,
    jobs: [job('format-check', 'skipped'), job('repo-guards', 'neutral')],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.equal(verdict.totals.missing, 2);
  assert.equal(verdict.totals.proven, 0);
});

test('cancelled job is inconclusive', () => {
  nextJobId = 600;
  const verdict = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    jobs: [job('format-check', 'cancelled')],
  });
  assert.equal(verdict.verdict, 'inconclusive');
});

test('setup-only failure is inconclusive while execution failure is red', () => {
  nextJobId = 700;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const setup = observe({
    inventory,
    jobs: [job('format-check', 'failure', [['Install dependencies', 'failure']])],
  });
  assert.equal(setup.verdict, 'inconclusive');
  const execution = observe({
    inventory,
    jobs: [job('format-check', 'failure', [['Run format check', 'failure']])],
  });
  assert.equal(execution.verdict, 'red');
});

test('workspace success without execution records stays unproven', () => {
  nextJobId = 800;
  const inventory = miniInventory({
    workspaces: ['cloudflare-sts#mint', '@kilocode/worker-utils'],
  });
  const verdict = observe({
    inventory,
    jobs: [
      job('test (cloudflare-sts mint)', 'success', [['Run STS mint tests']]),
      job('test (@kilocode/worker-utils)', 'success', [['Run tests']]),
    ],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.equal(verdict.totals.unproven, 2);
  assert.match(verdict.samples.unproven.items.join(','), /no-execution-record/);
});

test('workspace cache-skip of the command step is reported distinctly', () => {
  nextJobId = 900;
  const verdict = observe({
    inventory: miniInventory({ workspaces: ['kilo-mcp'] }),
    jobs: [job('test (kilo-mcp)', 'success', [['Run tests', 'skipped']])],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.match(verdict.samples.unproven.items.join(','), /command-step-not-run/);
});

test('script partition must match the expected command ids exactly', () => {
  nextJobId = 1000;
  const inventory = miniInventory({ scripts: ['test-scripts-1/2'] });
  const scripts = job('test-scripts (1/2)');
  const missing = observe({
    inventory,
    jobs: [scripts],
    logs: { [scripts.id]: { available: true, text: scriptLog('1/2', ['cmd-a']) } },
    scriptCommands: { '1/2': ['cmd-a', 'cmd-b'] },
  });
  assert.equal(missing.verdict, 'incomplete');
  assert.match(missing.samples.unproven.items.join(','), /script-commands-missing:cmd-b/);
  const scripts2 = job('test-scripts (1/2)');
  const extra = observe({
    inventory,
    jobs: [scripts2],
    logs: {
      [scripts2.id]: { available: true, text: scriptLog('1/2', ['cmd-a', 'cmd-b', 'cmd-z']) },
    },
    scriptCommands: { '1/2': ['cmd-a', 'cmd-b'] },
  });
  assert.equal(extra.verdict, 'incomplete');
  assert.match(extra.samples.unproven.items.join(','), /script-commands-extra:cmd-z/);
});

test('uts alternatives require exactly one successful execution step', () => {
  nextJobId = 1100;
  const inventory = miniInventory({ uts: ['identity-store-1'] });
  const both = observe({
    inventory,
    jobs: [
      job('uts-postgres (identity-store-1)', 'success', [
        ['Run UTS identity-store tests'],
        ['Run UTS identity-store tests against private Postgres'],
      ]),
    ],
  });
  assert.equal(both.verdict, 'incomplete');
  const neither = observe({
    inventory,
    jobs: [
      job('uts-postgres (identity-store-1)', 'success', [
        ['Run UTS identity-store tests', 'skipped'],
        ['Run UTS identity-store tests against private Postgres', 'skipped'],
      ]),
    ],
  });
  assert.equal(neither.verdict, 'incomplete');
  const one = observe({
    inventory,
    jobs: [
      job('uts-postgres (identity-store-1)', 'success', [
        ['Run UTS identity-store tests', 'skipped'],
        ['Run UTS identity-store tests against private Postgres'],
      ]),
    ],
  });
  assert.equal(one.verdict, 'complete-green');
});

test('shared trpc job covers both trpc groups only when its step ran', () => {
  nextJobId = 1200;
  const inventory = miniInventory({
    dedicated: ['trpc-checks'],
    typecheck: ['trpc'],
    lint: ['trpc'],
  });
  const green = observe({
    inventory,
    jobs: [job('trpc-checks', 'success', [['Typecheck and lint (trpc)']])],
  });
  assert.equal(green.verdict, 'complete-green');
  assert.equal(green.totals.proven, 3);
  const cached = observe({
    inventory,
    jobs: [job('trpc-checks', 'success', [['Typecheck and lint (trpc)', 'skipped']])],
  });
  assert.equal(cached.verdict, 'incomplete');
  assert.equal(cached.totals.unproven, 3);
});

test('extension verify needs both the firefox and verify steps', () => {
  nextJobId = 1300;
  const inventory = miniInventory({ extension: ['build-firefox', 'verify'] });
  const verdict = observe({
    inventory,
    jobs: [job('verify', 'success', [['Verify (typecheck, lint, unit tests)']])],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.match(verdict.samples.unproven.items.join(','), /build-firefox/);
});

test('unexpected and duplicate jobs block green', () => {
  nextJobId = 1400;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const verdict = observe({
    inventory,
    jobs: [
      job('format-check'),
      job('format-check'),
      job('mystery-job'),
      job('other-thing / format-check'),
    ],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.equal(verdict.totals.duplicate, 1);
  assert.equal(verdict.totals.unexpected, 2);
});

test('missing mobile shard is incomplete', () => {
  nextJobId = 1500;
  const inventory = miniInventory({ mobile: ['mobile-test-6/6'] });
  const verdict = observe({ inventory, jobs: [] });
  assert.equal(verdict.verdict, 'incomplete');
  assert.equal(verdict.totals.missing, 1);
});

test('empty inventory is never green', () => {
  const verdict = observe({ inventory: miniInventory({}), jobs: [] });
  assert.equal(verdict.verdict, 'incomplete');
});

test('invalid observation is inconclusive', () => {
  const verdict = reconcileFullRun({
    candidate: { repo: 'x' },
    inventory: { families: {} },
    jobs: [],
  });
  assert.equal(verdict.verdict, 'inconclusive');
});

test('qualified shadow job names match only known qualifiers', () => {
  nextJobId = 1600;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const verdict = observe({ inventory, jobs: [job('shadow-ci / format-check')] });
  assert.equal(verdict.verdict, 'complete-green');
});

test('bounded samples report overflow counts', () => {
  nextJobId = 1700;
  const identities = Array.from({ length: 30 }, (_, i) => `ws-${i}`);
  const verdict = observe({
    inventory: miniInventory({ workspaces: identities }),
    jobs: identities.map(id => job(`test (${id})`, 'success', [['Run tests']])),
  });
  assert.equal(verdict.samples.unproven.items.length, 20);
  assert.equal(verdict.samples.unproven.overflow, 10);
  const bounded = JSON.parse(formatVerdictRecord(verdict).slice('full-shadow-verdict '.length));
  assert.equal(bounded.results, undefined);
});

test('summary escapes hostile identity text', () => {
  nextJobId = 1800;
  const verdict = observe({
    inventory: miniInventory({ workspaces: ['x|y<script>'] }),
    jobs: [job('test (x|y<script>)', 'success', [['Run tests']])],
  });
  const summary = formatVerdictSummary(verdict);
  assert.ok(!summary.includes('<script>'));
  assert.ok(summary.includes('&lt;script&gt;'));
});

test('attempt jobs pagination collects every page and rejects duplicates', async () => {
  const page = (ids, total) => ({
    ok: true,
    json: async () => ({
      total_count: total,
      jobs: ids.map(id => ({
        id,
        name: `job-${id}`,
        status: 'completed',
        conclusion: 'success',
        steps: [],
      })),
    }),
  });
  const pages = [page([1, 2], 3), page([3], 3)];
  const jobs = await fetchAttemptJobs({
    repo: 'Kilo-Org/cloud',
    runId: '1',
    runAttempt: '1',
    token: 't',
    fetchImpl: async () => pages.shift(),
  });
  assert.equal(jobs.length, 3);
  const dupPages = [page([1, 1], 2)];
  await assert.rejects(
    fetchAttemptJobs({
      repo: 'Kilo-Org/cloud',
      runId: '1',
      runAttempt: '1',
      token: 't',
      fetchImpl: async () => dupPages.shift(),
    }),
    /duplicate job id/
  );
});

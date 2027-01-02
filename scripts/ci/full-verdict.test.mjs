import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  assertCheckoutMatches,
  collectObservation,
  expectedJobs,
  fetchAttemptJobs,
  fetchJobLog,
  fetchRunAttempt,
  formatVerdictRecord,
  formatVerdictSummary,
  FULL_SELECTION_STEP,
  FULL_VERDICT_CLI_USAGE,
  parseCloudAgentTerminalLines,
  reconcileFullRun,
  runFullVerdictCli,
  verdictExitCode,
} from './full-verdict.mjs';
import {
  DEDICATED_RULES,
  EXTENSION_JOB_EXCLUSIONS,
  fullInventory,
  JOB_EXCLUSIONS,
  MOBILE_JOB_EXCLUSIONS,
} from './full-inventory.mjs';
import { expectedScriptCommands } from './run-test-scripts.mjs';

const execFileAsync = promisify(execFile);
const REPO_HEAD_SHA = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const REPO_TREE = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const CANDIDATE = {
  repo: 'Kilo-Org/cloud',
  workflow: 'CI',
  runId: '4242',
  runAttempt: '1',
  runStartedAt: '2026-12-28T13:12:34Z',
  headSha: SHA,
  tree: TREE,
};

let nextJobId = 1;
function job(name, conclusion = 'success', steps = null, overrides = {}) {
  if (steps === null) {
    steps = name.startsWith('web-test (')
      ? [['Run web tests']]
      : name.startsWith('test-scripts (')
        ? [['Run script tests']]
        : name.startsWith('mobile-test (') || /mobile-test \(\d/.test(name)
          ? [['Test']]
          : [];
  }
  return {
    id: overrides.id ?? nextJobId++,
    run_id: 4242,
    run_attempt: 1,
    head_sha: SHA,
    name,
    status: 'completed',
    conclusion,
    ...overrides,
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
  repo = 'Kilo-Org/cloud',
  workflow = 'CI',
  runId = CANDIDATE.runId,
  runAttempt = CANDIDATE.runAttempt,
}) {
  const command = `ctest-${commandId}`;
  const header = {
    schema: 'ci-execution-record-batch-v1',
    repo,
    workflow,
    event: 'merge_group',
    runId,
    runAttempt,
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
function observe({
  inventory,
  jobs,
  logs = {},
  scriptCommands = {},
  candidate = CANDIDATE,
  missingObligations = [],
  mode = 'replay',
  ...rest
}) {
  return reconcileFullRun({
    candidate,
    inventory,
    jobs,
    logs,
    scriptCommands,
    missingObligations,
    mode,
    ...rest,
  });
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
  const format = job('format-check', 'success', [['Format check']]);
  const tc = job('typecheck (web)', 'success', [['Typecheck']]);
  const lintJob = job('lint (packages)', 'success', [['Lint']]);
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
    job('changes', 'success', [[FULL_SELECTION_STEP]]),
    job('test'),
  ];
  const verdict = observe({
    inventory,
    jobs,
    mode: 'enforce',
    logs: {
      [web.id]: { available: true, text: webLog(1) },
      [scripts.id]: { available: true, text: scriptLog('1/2', ['cmd-a', 'cmd-b']) },
      [agent.id]: { available: true, text: 'Cloud Agent logical part other: passed\n' },
    },
    scriptCommands: { '1/2': ['cmd-a', 'cmd-b'] },
  });
  assert.equal(verdict.verdict, 'complete-green');
  assert.equal(verdict.schema, 'full-verdict-v1');
  assert.equal(verdict.mode, 'enforce');
  assert.equal(verdict.shadowOnly, undefined);
  assert.equal(verdict.totals.expected, 11);
  assert.equal(verdict.totals.proven, 11);
  assert.match(formatVerdictRecord(verdict), /^full-verdict \{/);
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
    'x Cloud Agent logical part unit-9: passed\n2026-12-28T15:15:44.0949950Z Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: failed (exit 3)\nCloud Agent logical part other: cancelled (SIGTERM)\nnoise'
  );
  assert.equal(parts.get('unit-9'), undefined);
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

test('a workspace row proves by its suite-specific command step', () => {
  nextJobId = 800;
  const inventory = miniInventory({
    workspaces: ['cloudflare-sts#mint-core', '@kilocode/worker-utils'],
  });
  const verdict = observe({
    inventory,
    jobs: [
      job('test (cloudflare-sts mint-core)', 'success', [['Run STS mint tests']]),
      job('test (@kilocode/worker-utils)', 'success', [['Run tests']]),
    ],
  });
  assert.equal(verdict.verdict, 'complete-green');
  assert.equal(verdict.totals.proven, 2);
  assert.ok(verdict.results.every(r => r.reason === 'command-step'));
  const notifications = observe({
    inventory: miniInventory({
      workspaces: ['notifications#workers-1', 'notifications#node'],
    }),
    jobs: [
      job('test (notifications workers-1)', 'success', [['Run notifications Worker test shards']]),
      job('test (notifications node)', 'success', [['Run notifications Node tests']]),
    ],
  });
  assert.equal(notifications.verdict, 'complete-green');
  assert.equal(notifications.totals.proven, 2);
  const egress = observe({
    inventory: miniInventory({ workspaces: ['@kilocode/github-egress'] }),
    jobs: [job('test (@kilocode/github-egress)', 'success', [['Run tests']])],
  });
  assert.equal(egress.verdict, 'incomplete');
  assert.match(egress.samples.unproven.items.join(','), /Test AWS templates/);
  const mcp = observe({
    inventory: miniInventory({ workspaces: ['kilo-mcp'] }),
    jobs: [
      job('test (kilo-mcp)', 'success', [['Run tests'], ['Run kilo-mcp official MCP conformance']]),
    ],
  });
  assert.equal(mcp.verdict, 'complete-green');
});

test('all eight UTS repo-script shards prove by the repo, script, and unit step', () => {
  nextJobId = 850;
  const workspaces = Array.from(
    { length: 8 },
    (_, index) => `cloudflare-uts#repo-script-${index + 1}`
  );
  const verdict = observe({
    inventory: miniInventory({ workspaces }),
    jobs: workspaces.map((_, index) =>
      job(`test (cloudflare-uts repo-script-${index + 1})`, 'success', [
        ['Run UTS repo, script, and unit tests'],
      ])
    ),
  });
  assert.equal(verdict.verdict, 'complete-green');
  assert.equal(verdict.totals.proven, 8);
  const db = observe({
    inventory: miniInventory({ workspaces: ['@kilocode/db#shard-1', '@kilocode/db#shard-2'] }),
    jobs: [
      job('test (@kilocode/db shard-1)', 'success', [['Run @kilocode/db test shards']]),
      job('test (@kilocode/db shard-2)', 'success', [['Run @kilocode/db test shards']]),
    ],
  });
  assert.equal(db.verdict, 'complete-green');
  assert.equal(db.totals.proven, 2);
});

test('workspace cache-skip of the command step is reported distinctly', () => {
  nextJobId = 900;
  const verdict = observe({
    inventory: miniInventory({ workspaces: ['kilo-mcp'] }),
    jobs: [
      job('test (kilo-mcp)', 'success', [
        ['Run tests', 'skipped'],
        ['Run kilo-mcp official MCP conformance'],
      ]),
    ],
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
  for (const steps of [
    [
      ['Run UTS identity-store tests'],
      ['Run UTS identity-store tests against private Postgres'],
      ['Run UTS identity-store tests against private Postgres', 'skipped'],
    ],
    [
      ['Run UTS identity-store tests'],
      ['Run UTS identity-store tests', 'skipped'],
      ['Run UTS identity-store tests against private Postgres'],
    ],
  ]) {
    const duplicated = observe({
      inventory,
      jobs: [job('uts-postgres (identity-store-1)', 'success', steps)],
    });
    assert.equal(duplicated.verdict, 'incomplete');
    assert.match(duplicated.samples.unproven.items.join(','), /alternative-duplicate/);
  }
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

test('shared trpc job needs separate marker evidence for each leg', () => {
  nextJobId = 1200;
  const inventory = miniInventory({
    dedicated: ['trpc-checks'],
    typecheck: ['trpc'],
    lint: ['trpc'],
  });
  const green = observe({
    inventory,
    jobs: [
      job('trpc-checks', 'success', [
        ['Typecheck and lint (trpc)'],
        ['tRPC typecheck verified'],
        ['tRPC lint verified'],
      ]),
    ],
  });
  assert.equal(green.verdict, 'complete-green');
  assert.equal(green.totals.proven, 3);
  const oneLegCached = observe({
    inventory,
    jobs: [
      job('trpc-checks', 'success', [
        ['Typecheck and lint (trpc)'],
        ['tRPC typecheck verified', 'skipped'],
        ['tRPC lint verified'],
      ]),
    ],
  });
  assert.equal(oneLegCached.verdict, 'incomplete');
  assert.equal(oneLegCached.totals.proven, 1);
  assert.match(oneLegCached.samples.unproven.items.join(','), /typecheck:trpc/);
  const bothCached = observe({
    inventory,
    jobs: [
      job('trpc-checks', 'success', [
        ['Typecheck and lint (trpc)', 'skipped'],
        ['tRPC typecheck verified', 'skipped'],
        ['tRPC lint verified', 'skipped'],
      ]),
    ],
  });
  assert.equal(bothCached.verdict, 'incomplete');
  assert.equal(bothCached.totals.unproven, 3);
});

test('cacheable static and build jobs are unproven when the command step is skipped', () => {
  nextJobId = 1250;
  const cases = [
    [{ typecheck: ['web'] }, 'typecheck (web)', 'Typecheck'],
    [{ lint: ['web-1'] }, 'lint (web-1)', 'Lint'],
    [{ dedicated: ['build'] }, 'build', 'Build application'],
    [{ dedicated: ['format-check'] }, 'format-check', 'Format check'],
  ];
  for (const [families, jobName, step] of cases) {
    const cached = observe({
      inventory: miniInventory(families),
      jobs: [job(jobName, 'success', [[step, 'skipped']])],
    });
    assert.equal(cached.verdict, 'incomplete', jobName);
    assert.equal(cached.totals.unproven, 1, jobName);
    const ran = observe({
      inventory: miniInventory(families),
      jobs: [job(jobName, 'success', [[step]])],
    });
    assert.equal(ran.verdict, 'complete-green', jobName);
  }
  const gateway = observe({
    inventory: miniInventory({ dedicated: ['build-ai-gateway'] }),
    jobs: [
      job('build-ai-gateway', 'success', [
        ['Check ai-gateway Vercel config'],
        ['Build ai-gateway', 'skipped'],
      ]),
    ],
  });
  assert.equal(gateway.verdict, 'incomplete');
  const secureProxyConfigSkipped = observe({
    inventory: miniInventory({ dedicated: ['build-ai-gateway-secure-proxy'] }),
    jobs: [
      job('build-ai-gateway-secure-proxy', 'success', [
        ['Check ai-gateway-secure-proxy Next config', 'skipped'],
        ['Build ai-gateway-secure-proxy'],
      ]),
    ],
  });
  assert.equal(secureProxyConfigSkipped.verdict, 'incomplete');
  const secureProxyRan = observe({
    inventory: miniInventory({ dedicated: ['build-ai-gateway-secure-proxy'] }),
    jobs: [
      job('build-ai-gateway-secure-proxy', 'success', [
        ['Check ai-gateway-secure-proxy Next config'],
        ['Build ai-gateway-secure-proxy'],
      ]),
    ],
  });
  assert.equal(secureProxyRan.verdict, 'complete-green');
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

test('qualifiers bind each family to its configured caller prefix', () => {
  nextJobId = 1600;
  const inventory = miniInventory({
    dedicated: ['format-check'],
    mobile: ['mobile-lint'],
    extension: ['build-firefox', 'verify'],
  });
  const green = observe({
    inventory,
    mobileQualifier: 'mobile',
    extensionQualifier: 'extension',
    jobs: [
      job('format-check', 'success', [['Format check']]),
      job('mobile / mobile-lint'),
      job('extension / verify', 'success', [
        ['Build (Firefox MV3)'],
        ['Verify (typecheck, lint, unit tests)'],
      ]),
    ],
  });
  assert.equal(green.verdict, 'complete-green');
  const wrongFamily = observe({
    inventory,
    mobileQualifier: 'mobile',
    extensionQualifier: 'extension',
    jobs: [
      job('mobile / format-check', 'success', [['Format check']]),
      job('extension / mobile-lint'),
      job('extension / verify', 'success', [
        ['Build (Firefox MV3)'],
        ['Verify (typecheck, lint, unit tests)'],
      ]),
    ],
  });
  assert.equal(wrongFamily.verdict, 'incomplete');
  assert.equal(wrongFamily.totals.missing, 2);
  const ciPrefixed = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    ciQualifier: 'ci',
    jobs: [job('ci / format-check', 'success', [['Format check']])],
  });
  assert.equal(ciPrefixed.verdict, 'complete-green');
});

test('bounded samples report overflow counts', () => {
  nextJobId = 1700;
  const identities = Array.from({ length: 30 }, (_, i) => `ws-${i}`);
  const verdict = observe({
    inventory: miniInventory({ workspaces: identities }),
    jobs: identities.map(id => job(`test (${id})`, 'success', [['Run tests', 'skipped']])),
  });
  assert.equal(verdict.samples.unproven.items.length, 20);
  assert.equal(verdict.samples.unproven.overflow, 10);
  const bounded = JSON.parse(formatVerdictRecord(verdict).slice('full-verdict '.length));
  assert.equal(bounded.results, undefined);
});

test('summary escapes hostile identity text', () => {
  nextJobId = 1800;
  const verdict = observe({
    inventory: miniInventory({ workspaces: ['x|y<script>'] }),
    jobs: [job('test (x|y<script>)', 'success', [['Run tests', 'skipped']])],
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
        run_id: 1,
        run_attempt: 1,
        head_sha: SHA,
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

test('api coordinates are validated before any request', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('must not be called');
  };
  const base = { repo: 'Kilo-Org/cloud', runId: '4242', runAttempt: '1', token: 't', fetchImpl };
  for (const bad of [
    { repo: 'Kilo-Org' },
    { repo: 'Kilo-Org/cloud/../runs' },
    { repo: '../cloud' },
    { repo: 'Kilo-Org/..' },
    { repo: './cloud' },
    { repo: 'Kilo-Org/.' },
    { repo: '' },
    { runId: '0' },
    { runId: '-1' },
    { runId: '42x' },
    { runId: '../1' },
    { runAttempt: '0' },
    { runAttempt: '1.5' },
  ]) {
    await assert.rejects(fetchAttemptJobs({ ...base, ...bad }), { code: 'invalid-arguments' });
    await assert.rejects(fetchRunAttempt({ ...base, ...bad }), { code: 'invalid-arguments' });
  }
  for (const jobId of ['0', '-3', '1e3', '']) {
    await assert.rejects(fetchJobLog({ repo: 'Kilo-Org/cloud', jobId, token: 't', fetchImpl }), {
      code: 'invalid-arguments',
    });
  }
  await assert.rejects(fetchJobLog({ repo: 'noslash', jobId: '7', token: 't', fetchImpl }), {
    code: 'invalid-arguments',
  });
  assert.equal(calls, 0, 'no request is made for invalid coordinates');
});

test('incomplete or unknown inventory is a coverage defect', () => {
  nextJobId = 2000;
  const formatJob = () => job('format-check', 'success', [['Format check']]);
  const unknownFamily = observe({
    inventory: miniInventory({ dedicated: ['format-check'], security: ['sast'] }),
    jobs: [formatJob()],
  });
  assert.equal(unknownFamily.verdict, 'incomplete');
  assert.ok(unknownFamily.inventoryProblems.some(p => p.includes('unknown-family:security')));
  const suppliedMissing = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    jobs: [formatJob()],
    missingObligations: ['web:web-shard-1'],
  });
  assert.equal(suppliedMissing.verdict, 'incomplete');
  assert.ok(suppliedMissing.inventoryProblems.some(p => p.includes('web:web-shard-1')));
  const omitted = reconcileFullRun({
    candidate: CANDIDATE,
    inventory: miniInventory({ dedicated: ['format-check'], workspaces: [] }),
    jobs: [formatJob()],
    logs: {},
    scriptCommands: {},
  });
  assert.equal(omitted.verdict, 'incomplete');
  assert.ok(omitted.totals.inventoryProblems > 20);
  assert.ok(omitted.inventoryProblems.some(p => p.startsWith('missing-obligation:')));
  const wrongTotal = observe({
    inventory: { families: { dedicated: ['format-check'] }, cloudAgentRows: [], total: 500 },
    jobs: [formatJob()],
  });
  assert.equal(wrongTotal.verdict, 'incomplete');
  assert.ok(wrongTotal.inventoryProblems.some(p => p.includes('inventory-total-mismatch')));
  const rightTotal = observe({
    inventory: { families: { dedicated: ['format-check'] }, cloudAgentRows: [], total: 1 },
    jobs: [formatJob()],
  });
  assert.equal(rightTotal.verdict, 'complete-green');
  const duplicated = observe({
    inventory: miniInventory({ dedicated: ['format-check', 'format-check'] }),
    jobs: [formatJob()],
  });
  assert.equal(duplicated.verdict, 'incomplete');
  const unknownDb = observe({
    inventory: miniInventory({ db: ['no-such-suite'] }),
    jobs: [job('test-scripts-db (no-such-suite)')],
  });
  assert.equal(unknownDb.verdict, 'incomplete');
  assert.equal(unknownDb.totals.unproven, 1);
  const unknownUts = observe({
    inventory: miniInventory({ uts: ['no-such-suite'] }),
    jobs: [job('uts-postgres (no-such-suite)')],
  });
  assert.equal(unknownUts.verdict, 'incomplete');
  assert.equal(unknownUts.totals.unproven, 1);
});

test('failed control and migration jobs are never compatible with green', () => {
  nextJobId = 2100;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const base = () => [job('format-check', 'success', [['Format check']])];
  assert.equal(observe({ inventory, jobs: [...base(), job('test', 'failure')] }).verdict, 'red');
  assert.equal(
    observe({ inventory, jobs: [...base(), job('typecheck', 'failure')] }).verdict,
    'red'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('changes', 'cancelled')] }).verdict,
    'inconclusive'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('mobile-test-result', 'failure')] }).verdict,
    'red'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('test', 'success'), job('lint', 'skipped')] })
      .verdict,
    'complete-green'
  );
  const migrated = observe({ inventory, jobs: [...base(), job('uts-migrations', 'success')] });
  assert.equal(migrated.verdict, 'incomplete');
  assert.match(migrated.samples.unexpected.items.join(','), /uts-migrations/);
  assert.equal(
    observe({ inventory, jobs: [...base(), job('uts-migrations', 'failure')] }).verdict,
    'red'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('uts-migrations', 'cancelled')] }).verdict,
    'inconclusive'
  );
  assert.equal(
    observe({
      inventory,
      jobs: [...base(), job('uts-migrations', null, [], { status: 'in_progress' })],
    }).verdict,
    'inconclusive'
  );
  assert.equal(
    observe({
      inventory,
      jobs: [...base(), job('uts-migrations', null, [], { status: 'queued' })],
    }).verdict,
    'complete-green'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('uts-migrations', 'skipped')] }).verdict,
    'complete-green'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('some-new-job', 'failure')] }).verdict,
    'red'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('some-new-job', 'timed_out')] }).verdict,
    'inconclusive'
  );
});

test('job rows are bound to the run attempt and commit', () => {
  nextJobId = 2200;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  for (const overrides of [{ run_id: 9 }, { run_attempt: 7 }, { head_sha: 'd'.repeat(40) }]) {
    const verdict = observe({
      inventory,
      jobs: [job('format-check', 'success', [['Format check']], overrides)],
    });
    assert.equal(verdict.verdict, 'inconclusive', JSON.stringify(overrides));
    assert.ok(verdict.provenanceProblems.length > 0);
  }
});

test('every record provenance field is checked', () => {
  nextJobId = 2300;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const cases = [
    [{ sha: 'd'.repeat(40) }, /record-sha-mismatch/],
    [{ tree: 'd'.repeat(40) }, /record-tree-mismatch/],
    [{ runId: '9999' }, /record-run-mismatch/],
    [{ runAttempt: '2' }, /record-attempt-mismatch/],
    [{ shard: '2' }, /record-shard-mismatch/],
    [{ job: 'other-job' }, /record-job-mismatch/],
    [{ project: 'apps/other' }, /record-project-mismatch/],
    [{ repo: 'Other/repo' }, /record-repo-mismatch/],
    [{ workflow: 'Other CI' }, /record-workflow-mismatch/],
  ];
  for (const [overrides, pattern] of cases) {
    const web = job('web-test (1/1)');
    const verdict = observe({
      inventory,
      jobs: [web],
      logs: { [web.id]: { available: true, text: webLog(1, overrides) } },
    });
    assert.equal(verdict.verdict, 'inconclusive', JSON.stringify(overrides));
    assert.match(verdict.samples.inconclusive.items.join(','), pattern);
  }
});

test('result precedence holds for every pair', () => {
  nextJobId = 2400;
  const inventory = miniInventory({
    dedicated: ['format-check', 'repo-guards'],
    web: ['web-shard-1'],
  });
  const failedJob = () => job('format-check', 'failure', [['Format check', 'failure']]);
  const cancelledJob = () => job('format-check', 'cancelled');
  const greenGuards = () => job('repo-guards', 'success', [['Run plugin and inventory guards']]);
  const badProvenanceWeb = () => {
    const web = job('web-test (1/1)');
    return {
      web,
      logs: { [web.id]: { available: true, text: webLog(1, { tree: 'd'.repeat(40) }) } },
    };
  };
  const missingWeb = () => job('web-test (1/1)', 'skipped');
  {
    const { web, logs } = badProvenanceWeb();
    const verdict = observe({ inventory, jobs: [failedJob(), greenGuards(), web], logs });
    assert.equal(verdict.verdict, 'inconclusive', 'provenance before red');
  }
  {
    const verdict = observe({
      inventory,
      jobs: [failedJob(), job('repo-guards', 'cancelled'), missingWeb()],
    });
    assert.equal(verdict.verdict, 'red', 'red before inconclusive');
  }
  {
    const verdict = observe({ inventory, jobs: [failedJob(), greenGuards(), missingWeb()] });
    assert.equal(verdict.verdict, 'red', 'red before incomplete');
  }
  {
    const verdict = observe({ inventory, jobs: [cancelledJob(), greenGuards(), missingWeb()] });
    assert.equal(verdict.verdict, 'inconclusive', 'inconclusive before incomplete');
  }
  {
    const verdict = observe({
      inventory,
      jobs: [failedJob(), greenGuards(), missingWeb()],
      apiProblems: ['jobs-api-gap'],
    });
    assert.equal(verdict.verdict, 'red', 'red before api problems');
  }
  {
    const web = job('web-test (1/1)');
    const verdict = observe({
      inventory,
      jobs: [job('format-check', 'success', [['Format check']]), greenGuards(), web],
      logs: { [web.id]: { available: true, text: webLog(1) } },
      apiProblems: ['jobs-api-gap'],
    });
    assert.equal(verdict.verdict, 'inconclusive', 'api problems alone');
  }
});

test('duplicates keep the worst state regardless of order', () => {
  nextJobId = 2500;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const good = () => job('format-check', 'success', [['Format check']]);
  const bad = () => job('format-check', 'failure', [['Format check', 'failure']]);
  assert.equal(observe({ inventory, jobs: [good(), bad()] }).verdict, 'red');
  assert.equal(observe({ inventory, jobs: [bad(), good()] }).verdict, 'red');
  assert.equal(observe({ inventory, jobs: [good(), good()] }).verdict, 'incomplete');
});

test('confirmed failures inside cancelled or timed out jobs are red', () => {
  nextJobId = 2600;
  const webInventory = miniInventory({ web: ['web-shard-1'] });
  for (const conclusion of ['cancelled', 'timed_out']) {
    const web = job('web-test (1/1)', conclusion, [['Run web tests', 'failure']]);
    const verdict = observe({
      inventory: webInventory,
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
    assert.equal(verdict.verdict, 'red', conclusion);
  }
  const agentInventory = miniInventory({ 'cloud-agent': ['unit-1', 'unit-2'] }, ['unit-1+unit-2']);
  const agent = job('cloud-agent-next (unit-1+unit-2)', 'cancelled');
  const verdict = observe({
    inventory: agentInventory,
    jobs: [agent],
    logs: {
      [agent.id]: {
        available: true,
        text: 'Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: failed (exit 1)\n',
      },
    },
  });
  assert.equal(verdict.verdict, 'red');
});

test('cloud agent terminal lines are anchored and row-bound', () => {
  nextJobId = 2700;
  const inventory = miniInventory({ 'cloud-agent': ['unit-1', 'unit-2'] }, ['unit-1+unit-2']);
  const run = (text, extra = {}) => {
    const agent = job('cloud-agent-next (unit-1+unit-2)');
    return observe({
      inventory,
      jobs: [agent],
      logs: { [agent.id]: { available: true, text, ...extra } },
    });
  };
  assert.equal(
    run('Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: passed\n')
      .verdict,
    'complete-green'
  );
  assert.equal(
    run(
      '2026-12-28T15:15:44.0949950Z Cloud Agent logical part unit-1: passed\n2026-12-28T15:15:44.0949950Z Cloud Agent logical part unit-2: passed\n'
    ).verdict,
    'complete-green'
  );
  assert.equal(
    run(
      'expected "Cloud Agent logical part unit-1: passed"\nCloud Agent logical part unit-2: passed\n'
    ).verdict,
    'incomplete'
  );
  const duplicate = run(
    'Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: passed\n'
  );
  assert.equal(duplicate.verdict, 'incomplete');
  assert.match(duplicate.samples.unproven.items.join(','), /duplicate/);
  assert.equal(
    run(
      'Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: failed (exit 2)\n'
    ).verdict,
    'red'
  );
  assert.equal(
    run(
      'Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: cancelled (SIGTERM)\n'
    ).verdict,
    'inconclusive'
  );
  assert.equal(
    run('Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: passed\n', {
      truncated: true,
    }).verdict,
    'incomplete'
  );
  const outside = run(
    'Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: passed\nCloud Agent logical part workers-9: failed (exit 1)\n'
  );
  assert.equal(outside.verdict, 'red');
  const outsidePassed = run(
    'Cloud Agent logical part unit-1: passed\nCloud Agent logical part unit-2: passed\nCloud Agent logical part workers-9: passed\n'
  );
  assert.equal(outsidePassed.verdict, 'incomplete');
});

test('record gaps stay unproven or inconclusive; recovered flakes pass and are listed', () => {
  nextJobId = 2800;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const truncatedFlag = () => {
    const web = job('web-test (1/1)');
    return observe({
      inventory,
      jobs: [web],
      logs: { [web.id]: { available: true, text: webLog(1), truncated: true } },
    });
  };
  assert.equal(truncatedFlag().verdict, 'incomplete');
  const recovered = () => {
    const web = job('web-test (1/1)');
    return observe({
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
              { ...passedFile('apps/web/src/x.test.ts'), attempt: 2, recovery: 'recovered' },
            ],
          }),
        },
      },
    });
  };
  assert.equal(recovered().verdict, 'complete-green');
  assert.equal(recovered().totals.recovered, 1);
  assert.match(recovered().recovered.join(','), /web:web-shard-1:apps\/web\/src\/x\.test\.ts/);
  const missingLog = observe({ inventory, jobs: [job('web-test (1/1)')] });
  assert.equal(missingLog.verdict, 'inconclusive');
});

test('duplicate extension ownership is a named defect', () => {
  nextJobId = 2900;
  const verdict = observe({
    inventory: miniInventory({
      workspaces: ['kilo-extension#shard-1'],
      extension: ['verify'],
    }),
    jobs: [
      job('test (kilo-extension shard-1)', 'success', [['Run kilo-extension tests']]),
      job('verify', 'success', [['Verify (typecheck, lint, unit tests)']]),
    ],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.ok(verdict.reasons.includes('duplicate-extension-owner'));
});

test('a green job with a failed execution step is red', () => {
  nextJobId = 3000;
  const verdict = observe({
    inventory: miniInventory({ mobile: ['mobile-lint'] }),
    jobs: [job('mobile-lint', 'success', [['Lint', 'failure']])],
  });
  assert.equal(verdict.verdict, 'red');
});

test('sample items are length-bounded', () => {
  nextJobId = 3100;
  const longName = `job-${'x'.repeat(5000)}`;
  const verdict = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    jobs: [job('format-check', 'success', [['Format check']]), job(longName)],
  });
  for (const item of verdict.samples.unexpected.items) assert.ok(item.length <= 200);
  assert.ok(formatVerdictRecord(verdict).length < 4000);
});

test('attempt jobs pagination rejects a changed total and a short page', async () => {
  const page = (ids, total) => ({
    ok: true,
    json: async () => ({
      total_count: total,
      jobs: ids.map(id => ({
        id,
        run_id: 1,
        run_attempt: 1,
        head_sha: SHA,
        name: `job-${id}`,
        status: 'completed',
        conclusion: 'success',
        steps: [],
      })),
    }),
  });
  const changed = [page([1, 2], 3), page([3], 4)];
  await assert.rejects(
    fetchAttemptJobs({
      repo: 'Kilo-Org/cloud',
      runId: '1',
      runAttempt: '1',
      token: 't',
      fetchImpl: async () => changed.shift(),
    }),
    /total_count changed/
  );
  const short = [page([1], 3), page([], 3)];
  await assert.rejects(
    fetchAttemptJobs({
      repo: 'Kilo-Org/cloud',
      runId: '1',
      runAttempt: '1',
      token: 't',
      fetchImpl: async () => short.shift(),
    }),
    /empty before total_count/
  );
});

test('the verdict job, the gate, and downstream migrations are the only exclusions', () => {
  nextJobId = 3200;
  const inventory = miniInventory({ dedicated: ['format-check', 'vercel-firewall-rules'] });
  const verdict = observe({
    inventory,
    jobs: [
      job('format-check', 'success', [['Format check']]),
      job('vercel-firewall-rules / verify'),
      job('full-tests', null, [], { status: 'in_progress' }),
      job('deploy-gate', null, [], { status: 'queued' }),
      job('uts-migrations / migrate', null, [], { status: 'queued' }),
    ],
  });
  assert.equal(verdict.verdict, 'complete-green');
  const otherVerify = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    extensionQualifier: 'extension-full',
    jobs: [
      job('format-check', 'success', [['Format check']]),
      job('extension-full / verify', 'failure'),
    ],
  });
  assert.equal(otherVerify.verdict, 'red');
  const running = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    jobs: [
      job('format-check', 'success', [['Format check']]),
      job('some-check', null, [], { status: 'in_progress' }),
    ],
  });
  assert.equal(running.verdict, 'inconclusive');
});

test('an unconfigured firewall check is excluded, recorded, and must stay skipped', async () => {
  nextJobId = 4000;
  const inventory = miniInventory({
    dedicated: ['format-check', 'vercel-firewall-rules'],
  });
  const format = () => job('format-check', 'success', [['Format check']]);
  const unset = observe({
    inventory,
    firewallConfigured: false,
    jobs: [format(), job('vercel-firewall-rules', 'skipped')],
  });
  assert.equal(unset.verdict, 'complete-green');
  assert.equal(unset.totals.expected, 1);
  assert.equal(unset.totals.notConfigured, 1);
  assert.match(unset.notConfigured.join(','), /dedicated:vercel-firewall-rules/);
  assert.match(unset.notConfigured.join(','), /firewall-policy-variable-unset/);
  assert.match(formatVerdictSummary(unset), /Not configured/);
  const childRan = observe({
    inventory,
    firewallConfigured: false,
    jobs: [format(), job('vercel-firewall-rules / verify')],
  });
  assert.equal(childRan.verdict, 'incomplete');
  const callerRan = observe({
    inventory,
    firewallConfigured: false,
    jobs: [format(), job('vercel-firewall-rules')],
  });
  assert.equal(callerRan.verdict, 'incomplete');
  const callerFailed = observe({
    inventory,
    firewallConfigured: false,
    jobs: [format(), job('vercel-firewall-rules', 'failure')],
  });
  assert.equal(callerFailed.verdict, 'incomplete');
  const callerAbsent = observe({ inventory, firewallConfigured: false, jobs: [format()] });
  assert.equal(callerAbsent.verdict, 'incomplete');
  assert.ok(callerAbsent.inventoryProblems.includes('firewall-skipped-caller-count:0'));
  const callerTwice = observe({
    inventory,
    firewallConfigured: false,
    jobs: [
      format(),
      job('vercel-firewall-rules', 'skipped'),
      job('vercel-firewall-rules', 'skipped'),
    ],
  });
  assert.equal(callerTwice.verdict, 'incomplete');
  const wrongScope = observe({
    inventory,
    firewallConfigured: false,
    ciQualifier: 'ci',
    jobs: [
      job('ci / format-check', 'success', [['Format check']]),
      job('vercel-firewall-rules', 'skipped'),
    ],
  });
  assert.equal(wrongScope.verdict, 'incomplete');
  const configured = observe({
    inventory,
    firewallConfigured: true,
    jobs: [format(), job('vercel-firewall-rules / verify')],
  });
  assert.equal(configured.verdict, 'complete-green');
  assert.equal(configured.totals.notConfigured, 0);
  const missingFlag = await runFullVerdictCli({
    argv: ['--run-id', '4242', '--tree', TREE, '--mode', 'enforce'],
    env: {},
    stdout: { write: () => {} },
  });
  assert.equal(missingFlag.verdict, 'inconclusive');
  assert.match(missingFlag.reasons.join(','), /error:firewall-flag/);
  const badValue = await runFullVerdictCli({
    argv: ['--run-id', '4242', '--tree', TREE, '--firewall-configured', 'yes'],
    env: {},
    stdout: { write: () => {} },
  });
  assert.equal(badValue.verdict, 'inconclusive');
  assert.match(badValue.reasons.join(','), /error:firewall-flag/);
});

test('cli usage carries the enforcing contract and help needs no run', async () => {
  assert.match(
    FULL_VERDICT_CLI_USAGE,
    /--mode enforce --firewall-configured <true\|false> --mobile-qualifier 'mobile-full' --extension-qualifier 'extension-full'/
  );
  assert.doesNotMatch(FULL_VERDICT_CLI_USAGE, /exit-zero/);
  assert.match(FULL_VERDICT_CLI_USAGE, /0 only for a live enforce complete-green/);
  const replayLine = FULL_VERDICT_CLI_USAGE.split('\n').find(line =>
    line.startsWith('Offline replay:')
  );
  assert.ok(replayLine, 'the usage shows the replay form');
  for (const required of [
    '--run-id <id>',
    '--tree <sha>',
    '--jobs-file <path>',
    '--run-file <path>',
  ]) {
    assert.ok(replayLine.includes(required), `the replay form lists ${required}`);
  }
  const chunks = [];
  const result = await runFullVerdictCli({
    argv: ['--help'],
    env: {},
    stdout: { write: text => chunks.push(text) },
  });
  assert.equal(result, null);
  assert.match(chunks.join(''), /full-verdict-v1/);
});

test('a failed file is recovered only by a higher passed recovered attempt of the same variant', () => {
  nextJobId = 3300;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const run = rows => {
    const web = job('web-test (1/1)');
    return observe({
      inventory,
      jobs: [web],
      logs: { [web.id]: { available: true, text: webLog(1, { rows }) } },
    });
  };
  const failed = {
    ...passedFile('apps/web/src/a.test.ts'),
    status: 'failed',
    failureFingerprint: 'c'.repeat(64),
  };
  const other = passedFile('apps/web/src/b.test.ts');
  const skippedRetry = run([
    failed,
    {
      ...passedFile('apps/web/src/a.test.ts'),
      attempt: 2,
      status: 'skipped',
      recovery: 'inconclusive',
    },
    other,
  ]);
  assert.equal(skippedRetry.verdict, 'red');
  const sameAttempt = run([failed, passedFile('apps/web/src/a.test.ts'), other]);
  assert.equal(sameAttempt.verdict, 'red');
  const otherVariant = run([
    failed,
    {
      ...passedFile('apps/web/src/a.test.ts'),
      variant: 'other',
      attempt: 2,
      recovery: 'recovered',
    },
    other,
  ]);
  assert.equal(otherVariant.verdict, 'red');
  const noFirstAttempt = run([
    { ...passedFile('apps/web/src/a.test.ts'), attempt: 2, recovery: 'recovered' },
    other,
  ]);
  assert.equal(noFirstAttempt.verdict, 'incomplete');
  const persistent = run([
    { ...passedFile('apps/web/src/a.test.ts'), recovery: 'persistent' },
    other,
  ]);
  assert.equal(persistent.verdict, 'incomplete');
  const recovered = run([
    failed,
    { ...passedFile('apps/web/src/a.test.ts'), attempt: 2, recovery: 'recovered' },
    other,
  ]);
  assert.equal(recovered.verdict, 'complete-green');
  assert.equal(recovered.totals.recovered, 1);
});

test('exclusions match the raw job name only', () => {
  nextJobId = 3400;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const base = () => [job('format-check', 'success', [['Format check']])];
  assert.equal(
    observe({ inventory, jobs: [...base(), job('mobile-full / full-tests', 'failure')] }).verdict,
    'red'
  );
  assert.equal(
    observe({ inventory, jobs: [...base(), job('evil / deploy-gate', 'failure')] }).verdict,
    'red'
  );
  assert.equal(
    observe({
      inventory,
      jobs: [...base(), job('mobile-full / uts-migrations', null, [], { status: 'in_progress' })],
    }).verdict,
    'inconclusive'
  );
  assert.equal(
    observe({
      inventory,
      jobs: [...base(), job('uts-migrations / migrate', null, [], { status: 'queued' })],
    }).verdict,
    'complete-green'
  );
});

test('enforce mode requires the full-selection step in the changes job', () => {
  nextJobId = 3500;
  assert.equal(FULL_SELECTION_STEP, 'Enforce full selection v1');
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const format = () => job('format-check', 'success', [['Format check']]);
  const missing = observe({ inventory, mode: 'enforce', jobs: [format()] });
  assert.equal(missing.verdict, 'incomplete');
  assert.ok(missing.inventoryProblems.includes('full-selection-unproven'));
  const skipped = observe({
    inventory,
    mode: 'enforce',
    jobs: [format(), job('changes', 'success', [[FULL_SELECTION_STEP, 'skipped']])],
  });
  assert.equal(skipped.verdict, 'incomplete');
  const proven = observe({
    inventory,
    mode: 'enforce',
    jobs: [format(), job('changes', 'success', [[FULL_SELECTION_STEP]])],
  });
  assert.equal(proven.verdict, 'complete-green');
  const replay = observe({ inventory, jobs: [format()] });
  assert.equal(replay.verdict, 'complete-green');
});

test('carried-over jobs from an earlier attempt of the same run keep their records', () => {
  nextJobId = 3600;
  const candidate = { ...CANDIDATE, runAttempt: '2' };
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const carried = job('web-test (1/1)', 'success', null, {
    run_attempt: 2,
    started_at: '2026-12-28T13:03:56Z',
  });
  const verdict = observe({
    inventory,
    candidate,
    jobs: [carried],
    logs: {
      [carried.id]: { available: true, text: webLog(1, { runAttempt: '1' }) },
    },
  });
  assert.equal(verdict.verdict, 'complete-green');
  const startedInAttempt = job('web-test (1/1)', 'success', null, {
    run_attempt: 2,
    started_at: '2026-12-28T13:13:00Z',
  });
  const strict = observe({
    inventory,
    candidate,
    jobs: [startedInAttempt],
    logs: {
      [startedInAttempt.id]: { available: true, text: webLog(1, { runAttempt: '1' }) },
    },
  });
  assert.equal(strict.verdict, 'inconclusive');
  const futureAttempt = job('web-test (1/1)', 'success', null, {
    run_attempt: 2,
    started_at: '2026-12-28T13:03:56Z',
  });
  const future = observe({
    inventory,
    candidate,
    jobs: [futureAttempt],
    logs: {
      [futureAttempt.id]: { available: true, text: webLog(1, { runAttempt: '3' }) },
    },
  });
  assert.equal(future.verdict, 'inconclusive');
});

test('the firewall check proves only through its verify child job', () => {
  nextJobId = 3700;
  const inventory = miniInventory({ dedicated: ['vercel-firewall-rules'] });
  const bareGreen = observe({ inventory, jobs: [job('vercel-firewall-rules')] });
  assert.equal(bareGreen.verdict, 'incomplete');
  const bareSkipped = observe({
    inventory,
    jobs: [job('vercel-firewall-rules', 'skipped')],
  });
  assert.equal(bareSkipped.verdict, 'incomplete');
  assert.equal(bareSkipped.totals.unexpected, 0);
  const legacy = observe({
    inventory,
    jobs: [job('vercel-firewall-rules / vercel-firewall-read')],
  });
  assert.equal(legacy.verdict, 'incomplete');
  const child = observe({ inventory, jobs: [job('vercel-firewall-rules / verify')] });
  assert.equal(child.verdict, 'complete-green');
  for (const [ciQualifier, name] of [
    ['ci', 'ci / vercel-firewall-rules'],
    ['ci', 'vercel-firewall-rules / verify'],
    ['ci', 'mobile-full / vercel-firewall-rules / verify'],
    [null, 'ci / vercel-firewall-rules / verify'],
    [null, 'mobile-full / vercel-firewall-rules'],
  ]) {
    const wrong = observe({ inventory, ciQualifier, jobs: [job(name)] });
    assert.equal(wrong.verdict, 'incomplete', name);
    assert.equal(wrong.totals.proven, 0, name);
  }
  const callerFailed = observe({ inventory, jobs: [job('vercel-firewall-rules', 'failure')] });
  assert.equal(callerFailed.verdict, 'red');
  const contradiction = observe({
    inventory,
    jobs: [job('vercel-firewall-rules / verify'), job('vercel-firewall-rules', 'skipped')],
  });
  assert.equal(contradiction.verdict, 'incomplete');
});

test('a dedicated identity without a step mapping is a hard inventory problem', () => {
  nextJobId = 3740;
  const verdict = observe({
    inventory: miniInventory({ dedicated: ['format-check', 'new-check'] }),
    jobs: [
      job('format-check', 'success', [['Format check']]),
      job('new-check', 'success', [['Run new check']]),
    ],
  });
  assert.equal(verdict.verdict, 'incomplete');
  assert.ok(verdict.inventoryProblems.includes('dedicated-steps-unknown:new-check'));
  const known = observe({
    inventory: miniInventory({
      dedicated: DEDICATED_RULES.flatMap(rule => rule.legs ?? [rule.check]),
    }),
    jobs: [],
  });
  assert.deepEqual(known.inventoryProblems, []);
});

test('the real inventory expects every wiring leg to run its suites', () => {
  const legs = expectedJobs(fullInventory()).filter(({ jobName }) =>
    jobName.startsWith('ci-wiring')
  );
  assert.deepEqual(
    legs.map(({ identity, jobName, kind, steps }) => ({ identity, jobName, kind, steps })),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
      .map(shard => ({
        identity: `ci-wiring (${shard}/12)`,
        jobName: `ci-wiring (${shard}/12)`,
        kind: 'steps',
        steps: ['Test workflow wiring'],
      }))
      .sort((a, b) => (a.jobName < b.jobName ? -1 : a.jobName > b.jobName ? 1 : 0))
  );
});

test('dedicated steps carried by the inventory rule are required', () => {
  nextJobId = 3745;
  const dedicatedRules = [
    { check: 'format-check', steps: ['Rule step'] },
    {
      check: 'split-check',
      legs: ['split-check (1/2)', 'split-check (2/2)'],
      steps: ['Shared'],
    },
    { check: 'empty-check', steps: [] },
  ];
  const run = (dedicated, jobs) =>
    reconcileFullRun(
      {
        candidate: CANDIDATE,
        mode: 'replay',
        missingObligations: [],
        inventory: miniInventory({ dedicated }),
        jobs,
      },
      { dedicatedRules }
    );
  const legs = ['split-check (1/2)', 'split-check (2/2)'];
  const second = () => job(legs[1], 'success', [['Shared']]);
  assert.equal(
    run(
      ['format-check', ...legs],
      [
        job('format-check', 'success', [['Rule step']]),
        job(legs[0], 'success', [['Shared']]),
        second(),
      ]
    ).verdict,
    'complete-green'
  );
  assert.equal(
    run(['format-check'], [job('format-check', 'success', [['Format check']])]).verdict,
    'incomplete'
  );
  const partial = run(legs, [job(legs[0], 'success', [['Shared', 'skipped']]), second()]);
  assert.equal(partial.verdict, 'incomplete');
  assert.match(partial.samples.unproven.items.join(','), /step-not-run:Shared/);
  const empty = run(['empty-check'], [job('empty-check')]);
  assert.equal(empty.verdict, 'incomplete');
  assert.ok(empty.inventoryProblems.includes('dedicated-steps-unknown:empty-check'));
});

test('only exact excluded names and nested migrations are excluded', () => {
  nextJobId = 3750;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  for (const name of ['full-tests-extra', 'deploy-gate-extra', 'uts-migrations-extra']) {
    const verdict = observe({
      inventory,
      jobs: [
        job('format-check', 'success', [['Format check']]),
        job(name, null, [], { status: 'queued' }),
      ],
    });
    assert.equal(verdict.verdict, 'inconclusive', name);
  }
});

test('a passed retry without the recovered label does not clear a failure', () => {
  nextJobId = 3775;
  const web = job('web-test (1/1)');
  const verdict = observe({
    inventory: miniInventory({ web: ['web-shard-1'] }),
    jobs: [web],
    logs: {
      [web.id]: {
        available: true,
        text: webLog(1, {
          rows: [
            {
              ...passedFile('apps/web/src/a.test.ts'),
              status: 'failed',
              failureFingerprint: 'c'.repeat(64),
            },
            { ...passedFile('apps/web/src/a.test.ts'), attempt: 2, recovery: 'none' },
          ],
        }),
      },
    },
  });
  assert.equal(verdict.verdict, 'red');
});

test('a setup-step failure is inconclusive for the review-listed step names', () => {
  nextJobId = 3800;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  for (const step of [
    'Install psql wrapper',
    'Install the pinned toolchain',
    'Cache the cargo registry',
    'Save compiler plugins',
    'Populate auto-routing Python venv',
    'Build the SSH test server',
    'Create the manual request label test database',
    'Prepare the session-sync account database',
    'Clone the manual request label test database',
    'Probe warm oxfmt cache',
  ]) {
    const verdict = observe({
      inventory,
      jobs: [job('format-check', 'failure', [[step, 'failure']])],
    });
    assert.equal(verdict.verdict, 'inconclusive', step);
  }
});

test('checkout matching requires the exact head and tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'full-verdict-git-'));
  const git = args =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  git(['init', '-q']);
  writeFileSync(join(dir, 'file.txt'), 'one\n');
  git(['add', '.']);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one']);
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  assertCheckoutMatches({ headSha: head, tree, cwd: dir });
  assertCheckoutMatches({ headSha: head, tree, cwd: dir, strictHead: true });
  writeFileSync(join(dir, 'file.txt'), 'two\n');
  git(['add', '.']);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'two']);
  assert.throws(
    () => assertCheckoutMatches({ headSha: head, tree, cwd: dir, strictHead: true }),
    /does not match/
  );
  assert.throws(() => assertCheckoutMatches({ headSha: head, tree, cwd: dir }), /does not match/);
  git([
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'three',
  ]);
  assert.throws(() => assertCheckoutMatches({ headSha: head, tree, cwd: dir }), /does not match/);
  assert.throws(
    () => assertCheckoutMatches({ headSha: head, tree: 'd'.repeat(40), cwd: dir }),
    /does not match/
  );
  assert.throws(
    () => assertCheckoutMatches({ headSha: 'e'.repeat(40), tree, cwd: dir }),
    /cannot be verified|does not match/
  );
  const headTree = git(['rev-parse', 'HEAD^{tree}']);
  assertCheckoutMatches({ headSha: 'e'.repeat(40), tree: headTree, cwd: dir, trustTree: true });
});

test('pagination fails when the page limit leaves rows unread', async () => {
  const page = {
    ok: true,
    json: async () => ({
      total_count: 3,
      jobs: [
        {
          id: 1,
          run_id: 1,
          run_attempt: 1,
          head_sha: SHA,
          name: 'job-1',
          status: 'completed',
          conclusion: 'success',
          steps: [],
        },
      ],
    }),
  };
  await assert.rejects(
    fetchAttemptJobs({
      repo: 'Kilo-Org/cloud',
      runId: '1',
      runAttempt: '1',
      token: 't',
      maxPages: 1,
      fetchImpl: async () => page,
    }),
    /pagination incomplete/
  );
});

const CONTROL_ROWS = [
  'changes',
  'typecheck',
  'lint',
  'test',
  'uts-migrations-gated',
  'mobile-full',
  'extension-full',
  'full-tests',
  'deploy-gate',
  'mobile-full / mobile-changes',
  'mobile-full / mobile-test-result',
  'extension-full / changes',
  'extension-full / e2e-chrome',
];

test('the spawned fixture carries every control row of the three workflows', () => {
  assert.deepEqual(
    [...CONTROL_ROWS].sort(),
    [
      ...Object.keys(JOB_EXCLUSIONS).filter(name => name !== 'uts-migrations'),
      ...Object.keys(MOBILE_JOB_EXCLUSIONS).map(name => `mobile-full / ${name}`),
      ...Object.keys(EXTENSION_JOB_EXCLUSIONS).map(name => `extension-full / ${name}`),
    ].sort()
  );
});

function spawnFixture({ firewall = 'true' } = {}) {
  const headSha = REPO_HEAD_SHA;
  const tree = REPO_TREE;
  const candidate = { ...CANDIDATE, headSha, tree };
  const inventory = fullInventory();
  const qualifiers = {
    mobileQualifier: 'mobile-full',
    extensionQualifier: 'extension-full',
    firewallConfigured: firewall === 'true',
  };
  const expectations = expectedJobs(inventory, qualifiers);
  const byJob = new Map();
  for (const expectation of expectations) {
    const display =
      expectation.identity === 'vercel-firewall-rules'
        ? 'vercel-firewall-rules / verify'
        : expectation.qualifier
          ? `${expectation.qualifier} / ${expectation.jobName}`
          : expectation.jobName;
    const entry = byJob.get(display) ?? { display, steps: new Set(), expectations: [] };
    for (const step of expectation.steps ?? []) entry.steps.add(step);
    if (expectation.alternatives) entry.steps.add(expectation.alternatives[0]);
    if (expectation.recordStep) entry.steps.add(expectation.recordStep);
    entry.expectations.push(expectation);
    byJob.set(display, entry);
  }
  let fixtureJobId = 10000;
  const fixtureJob = (name, conclusion = 'success', steps = null, overrides = {}) =>
    job(name, conclusion, steps, { ...overrides, id: fixtureJobId++ });
  const jobs = [];
  const logs = {};
  for (const entry of byJob.values()) {
    const created = fixtureJob(
      entry.display,
      'success',
      [...entry.steps].map(name => [name]),
      {
        head_sha: headSha,
      }
    );
    jobs.push(created);
    for (const expectation of entry.expectations) {
      if (expectation.kind === 'records' && expectation.family === 'web') {
        logs[created.id] = recordLog({
          job: 'web-test',
          shard: expectation.recordShard,
          project: 'apps/web',
          runner: 'jest',
          commandId: `web-test:apps/web:${expectation.recordShard}:attempt1`,
          rows: [passedFile('apps/web/src/spawn.test.ts')],
          sha: headSha,
          tree,
        });
      } else if (expectation.kind === 'records') {
        logs[created.id] = recordLog({
          job: 'mobile-test',
          shard: expectation.recordShard,
          project: 'apps/mobile',
          runner: 'vitest',
          commandId: `mobile-test:apps/mobile:${expectation.recordShard}:attempt1`,
          rows: [passedFile('apps/mobile/src/spawn.test.ts')],
          sha: headSha,
          tree,
        });
      } else if (expectation.kind === 'script-records') {
        logs[created.id] = scriptLog(
          expectation.recordShard,
          expectedScriptCommands(expectation.recordShard),
          { sha: headSha, tree }
        );
      } else if (expectation.kind === 'cloud-agent-part') {
        logs[created.id] =
          `${logs[created.id] ?? ''}Cloud Agent logical part ${expectation.part}: passed\n`;
      }
    }
  }
  for (const name of CONTROL_ROWS) {
    jobs.push(
      fixtureJob(name, 'success', name === 'changes' ? [[FULL_SELECTION_STEP]] : [], {
        head_sha: headSha,
      })
    );
  }
  if (firewall === 'false') {
    jobs.push(fixtureJob('vercel-firewall-rules', 'skipped', [], { head_sha: headSha }));
  }
  jobs.push(fixtureJob('full-tests', null, [], { head_sha: headSha, status: 'in_progress' }));
  jobs.push(fixtureJob('uts-migrations', null, [], { head_sha: headSha, status: 'queued' }));
  return { headSha, tree, candidate, jobs, logs, run: {} };
}

const FETCH_STUB = `
import { readFileSync } from 'node:fs';
const root = new URL('./', import.meta.url);
const { jobs } = JSON.parse(readFileSync(new URL('jobs.json', root), 'utf8'));
const run = JSON.parse(readFileSync(new URL('run.json', root), 'utf8'));
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.hostname === 'productionresults.blob.core.windows.net') {
    if (new Headers(options.headers).has('authorization')) throw new Error('token leaked');
    return new Response(readFileSync(new URL('logs' + url.pathname + '.log', root)));
  }
  if (url.pathname.endsWith('/actions/runs/4242/attempts/1')) return Response.json(run);
  if (url.pathname.endsWith('/actions/runs/4242/attempts/1/jobs')) {
    const page = Number(url.searchParams.get('page'));
    return Response.json({
      total_count: jobs.length,
      jobs: jobs.slice((page - 1) * 100, page * 100),
    });
  }
  const log = /\\/actions\\/jobs\\/(\\d+)\\/logs$/.exec(url.pathname);
  if (!log) throw new Error('unexpected request');
  return new Response(null, {
    status: 302,
    headers: { location: 'https://productionresults.blob.core.windows.net/' + log[1] },
  });
};
`;

function writeSpawnFiles({ headSha, jobs, logs, run }) {
  const dir = mkdtempSync(join(tmpdir(), 'full-verdict-spawn-'));
  const logsDir = join(dir, 'logs');
  mkdirSync(logsDir);
  for (const [id, text] of Object.entries(logs)) writeFileSync(join(logsDir, `${id}.log`), text);
  writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ total_count: jobs.length, jobs }));
  writeFileSync(join(dir, 'stub.mjs'), FETCH_STUB);
  writeFileSync(
    join(dir, 'run.json'),
    JSON.stringify({
      id: 4242,
      run_attempt: 1,
      status: 'in_progress',
      conclusion: null,
      head_sha: headSha,
      name: 'CI',
      event: 'push',
      head_branch: 'main',
      run_started_at: CANDIDATE.runStartedAt,
      ...run,
    })
  );
  return dir;
}

async function runCli(args, env = process.env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      encoding: 'utf8',
      env,
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code === 'string') throw error;
    return {
      status: typeof error.code === 'number' ? error.code : null,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

const SPAWN_CONCURRENCY = Math.min(availableParallelism(), 6);

async function runPool(items, worker, limit = SPAWN_CONCURRENCY) {
  const results = new Array(items.length);
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, work)
  );
  const failed = settled.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

async function spawnVerdict(
  dir,
  { tree, headSha },
  mode,
  { firewall = 'true', extra = [], env, summary = join(dir, 'summary.md') } = {}
) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(GITHUB_|GH_)/.test(key))
  );
  const result = await runCli(
    [
      '--import',
      join(dir, 'stub.mjs'),
      join(process.cwd(), 'scripts/ci/full-verdict.mjs'),
      '--run-id',
      '4242',
      '--attempt',
      '1',
      '--tree',
      tree,
      '--mode',
      mode,
      '--firewall-configured',
      firewall,
      '--mobile-qualifier',
      'mobile-full',
      '--extension-qualifier',
      'extension-full',
      ...extra,
    ],
    {
      ...inherited,
      GITHUB_STEP_SUMMARY: summary,
      ...(mode === 'enforce'
        ? {
            GH_TOKEN: 'stub-token',
            GITHUB_REPOSITORY: 'Kilo-Org/cloud',
            GITHUB_RUN_ID: '4242',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_SHA: headSha,
          }
        : {}),
      ...env,
    }
  );
  const records = result.stdout.split('\n').filter(line => line.startsWith('full-verdict '));
  assert.equal(records.length, 1, result.stderr);
  return { ...result, record: JSON.parse(records[0].slice('full-verdict '.length)) };
}

const replayFiles = dir => [
  '--jobs-file',
  join(dir, 'jobs.json'),
  '--run-file',
  join(dir, 'run.json'),
  '--logs-dir',
  join(dir, 'logs'),
];

async function spawnCli(dir, tree, extra = []) {
  return spawnVerdict(dir, { tree }, 'replay', { extra: [...replayFiles(dir), ...extra] });
}

async function liveVerdict(change = () => {}, options = {}) {
  const fixture = spawnFixture({ firewall: options.firewall });
  change(fixture);
  return spawnVerdict(writeSpawnFiles(fixture), fixture, 'enforce', options);
}
const rowNamed = (fixture, name) => fixture.jobs.find(row => row.name === name);

describe('spawned CLI', { concurrency: Math.min(availableParallelism(), 6) }, () => {
  test('a healthy full run of the real inventory is a live complete-green with exit zero', async () => {
    await runPool(['true', 'false'], async firewall => {
      const green = await liveVerdict(undefined, { firewall });
      assert.deepEqual(green.record.reasons, []);
      assert.equal(green.record.verdict, 'complete-green');
      assert.equal(green.record.mode, 'enforce');
      assert.equal(green.record.totals.unexpected, 0);
      assert.equal(green.status, 0, green.stderr);
    });
  });

  test('the extension selection row never proves full selection and its failure is red', async () => {
    const [misplaced, failed] = await runPool(
      [
        fixture => {
          const step = rowNamed(fixture, 'changes').steps;
          rowNamed(fixture, 'changes').steps = [];
          rowNamed(fixture, 'extension-full / changes').steps = step;
        },
        fixture => {
          rowNamed(fixture, 'extension-full / changes').conclusion = 'failure';
        },
      ],
      change => liveVerdict(change)
    );
    assert.equal(misplaced.record.verdict, 'incomplete');
    assert.ok(misplaced.record.inventoryProblems.includes('full-selection-unproven'));
    assert.equal(misplaced.status, 1);
    assert.equal(failed.record.verdict, 'red');
    assert.equal(failed.status, 1);
  });

  test('live enforce rejects every run that is not the checked-out push to main', async () => {
    await runPool(
      [
        [{ event: 'merge_group' }, {}, 'run-not-main-push'],
        [{ head_branch: 'feature' }, {}, 'run-not-main-push'],
        [{}, { env: { GITHUB_SHA: 'f'.repeat(40) } }, 'environment-mismatch'],
        [{}, { env: { GITHUB_REPOSITORY: 'Kilo-Org/other' } }, 'environment-mismatch'],
        [{}, { env: { GITHUB_RUN_ATTEMPT: '2' } }, 'environment-mismatch'],
      ],
      async ([run, options, code]) => {
        const result = await liveVerdict(fixture => Object.assign(fixture.run, run), options);
        assert.deepEqual(result.record.reasons, [`error:${code}`]);
        assert.equal(result.status, 1);
      }
    );
  });

  test('live enforce rejects another commit even when it has the same tree', async () => {
    const objects = mkdtempSync(join(tmpdir(), 'full-verdict-objects-'));
    const store = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
      { encoding: 'utf8' }
    ).trim();
    const objectEnv = { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: store };
    const fixture = spawnFixture();
    const other = execFileSync('git', ['commit-tree', fixture.tree, '-m', 'same tree'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...objectEnv,
        GIT_AUTHOR_NAME: 'fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.test',
      },
    }).trim();
    assert.notEqual(other, fixture.headSha);
    for (const row of fixture.jobs) row.head_sha = other;
    const moved = { ...fixture, headSha: other };
    const result = await spawnVerdict(writeSpawnFiles(moved), moved, 'enforce', { env: objectEnv });
    assert.deepEqual(result.record.reasons, ['error:checkout-mismatch']);
    assert.equal(result.status, 1);
  });

  test('replay and live inputs never mix and unknown flags are rejected', async () => {
    const fixture = spawnFixture();
    const dir = writeSpawnFiles(fixture);
    await runPool(
      [
        ['enforce', ['--jobs-file', join(dir, 'jobs.json')], 'mode-mismatch'],
        ['enforce', ['--run-file', join(dir, 'run.json')], 'mode-mismatch'],
        ['enforce', ['--logs-dir', join(dir, 'logs')], 'mode-mismatch'],
        ['replay', [], 'mode-mismatch'],
        ['enforce', ['--bogus', '1'], 'invalid-arguments'],
        ['enforce', ['--mobile-qualifer=mobile-full'], 'invalid-arguments'],
        ['enforce', ['--head-sha', fixture.headSha], 'invalid-arguments'],
        ['replay', [...replayFiles(dir), '--replay-exit-zero-on-green=true'], 'invalid-arguments'],
      ],
      async ([mode, extra, code], index) => {
        const result = await spawnVerdict(dir, fixture, mode, {
          extra,
          summary: join(dir, `summary-${index}.md`),
        });
        assert.deepEqual(result.record.reasons, [`error:${code}`], extra.join(' '));
        assert.equal(result.status, 1);
      }
    );
  });

  test('a green verdict whose output cannot be written is not green', async () => {
    await runPool(
      [
        { extra: ['--summary-file', '/nonexistent-full-verdict/summary.md'] },
        { env: { GITHUB_STEP_SUMMARY: '/nonexistent-full-verdict/summary.md' } },
      ],
      async options => {
        const result = await liveVerdict(undefined, options);
        assert.equal(result.record.verdict, 'inconclusive');
        assert.deepEqual(result.record.reasons, ['error:output-unwritable']);
        assert.equal(result.status, 1);
      }
    );
  });

  test('a failed verdict file still persists the error summary', async () => {
    const fixture = spawnFixture();
    const dir = writeSpawnFiles(fixture);
    const summaryFile = join(dir, 'persisted-summary.md');
    const result = await spawnVerdict(dir, fixture, 'enforce', {
      extra: [
        '--verdict-file',
        '/nonexistent-full-verdict/verdict.json',
        '--summary-file',
        summaryFile,
      ],
    });
    assert.equal(result.record.verdict, 'inconclusive');
    assert.deepEqual(result.record.reasons, ['error:output-unwritable']);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(summaryFile, 'utf8'), readFileSync(join(dir, 'summary.md'), 'utf8'));
    assert.match(readFileSync(summaryFile, 'utf8'), /Verdict: `inconclusive`/);
  });

  test('the two summaries are written independently', async () => {
    const fixture = spawnFixture();
    const dir = writeSpawnFiles(fixture);
    const summaryFile = join(dir, 'only-file.md');
    const [badFile, badStep] = await runPool(
      [
        () =>
          spawnVerdict(dir, fixture, 'enforce', {
            extra: ['--summary-file', '/nonexistent-full-verdict/summary.md'],
          }),
        () =>
          spawnVerdict(dir, fixture, 'enforce', {
            extra: ['--summary-file', summaryFile],
            env: { GITHUB_STEP_SUMMARY: '/nonexistent-full-verdict/summary.md' },
          }),
      ],
      spawn => spawn()
    );
    assert.equal(badFile.record.verdict, 'inconclusive');
    assert.match(
      readFileSync(join(dir, 'summary.md'), 'utf8'),
      /Verdict: `inconclusive`/,
      'a failed summary file does not prevent the step summary'
    );
    assert.equal(badStep.record.verdict, 'inconclusive');
    assert.match(readFileSync(summaryFile, 'utf8'), /Verdict: `inconclusive`/);
  });

  test('a failed step summary leaves no verdict file behind', async () => {
    const fixture = spawnFixture();
    const dir = writeSpawnFiles(fixture);
    const verdictFile = join(dir, 'verdict.json');
    const extra = ['--verdict-file', verdictFile];
    const failed = await spawnVerdict(dir, fixture, 'enforce', {
      extra,
      env: { GITHUB_STEP_SUMMARY: '/nonexistent-full-verdict/summary.md' },
    });
    assert.deepEqual(failed.record.reasons, ['error:output-unwritable']);
    assert.equal(existsSync(verdictFile), false);
    const written = await spawnVerdict(dir, fixture, 'enforce', { extra });
    assert.equal(written.status, 0, written.stderr);
    assert.equal(JSON.parse(readFileSync(verdictFile, 'utf8')).verdict, 'complete-green');
  });

  test('spawned help prints the usage without a record and exits one', async () => {
    const help = await runCli([join(process.cwd(), 'scripts/ci/full-verdict.mjs'), '--help']);
    assert.equal(help.stdout, `${FULL_VERDICT_CLI_USAGE}\n`);
    assert.equal(help.status, 1);
    assert.match(FULL_VERDICT_CLI_USAGE, /--help alone prints this text and exits 1/);
  });

  test('spawned replay never exits zero and prints the record for every verdict', async () => {
    const fixture = spawnFixture();
    const dir = writeSpawnFiles(fixture);
    const redFixture = spawnFixture();
    const formatJob = redFixture.jobs.find(j => j.name === 'format-check');
    formatJob.conclusion = 'failure';
    formatJob.steps = [
      { name: 'Format check', status: 'completed', conclusion: 'failure', number: 1 },
    ];
    const redDir = writeSpawnFiles(redFixture);
    const errorDir = mkdtempSync(join(tmpdir(), 'full-verdict-spawn-'));
    const [green, red, errored] = await runPool(
      [
        () => spawnCli(dir, fixture.tree),
        () => spawnCli(redDir, redFixture.tree),
        () =>
          runCli(
            [
              join(process.cwd(), 'scripts/ci/full-verdict.mjs'),
              '--run-id',
              '4242',
              '--attempt',
              '1',
              '--tree',
              fixture.tree,
              '--mode',
              'enforce',
              '--firewall-configured',
              'true',
              '--jobs-file',
              join(errorDir, 'missing.json'),
            ],
            { ...process.env, GITHUB_STEP_SUMMARY: join(errorDir, 'summary.md') }
          ),
      ],
      spawn => spawn()
    );
    assert.equal(green.status, 1, green.stderr);
    assert.equal(green.record.verdict, 'complete-green');
    assert.equal(green.record.mode, 'replay');
    assert.equal(red.status, 1);
    assert.match(red.stdout, /^full-verdict \{.*"verdict":"red"/);
    assert.equal(errored.status, 1);
    assert.match(errored.stdout, /^full-verdict \{.*"verdict":"inconclusive"/);
    assert.match(errored.stdout, /"error:mode-mismatch"/);
  });
});

test('only an enforcing complete-green maps to exit zero', () => {
  assert.equal(verdictExitCode({ verdict: 'complete-green', mode: 'enforce' }), 0);
  assert.equal(verdictExitCode({ verdict: 'complete-green', mode: 'replay' }), 1);
  assert.equal(verdictExitCode({ verdict: 'complete-green' }), 1);
  for (const verdict of ['red', 'incomplete', 'inconclusive'])
    assert.equal(verdictExitCode({ verdict, mode: 'enforce' }), 1);
  assert.equal(verdictExitCode(null), 1);
});

test('a failed log download is recorded by a fixed code', async () => {
  nextJobId = 4500;
  const web = job('web-test (1/1)');
  const observation = await collectObservation({
    repo: 'Kilo-Org/cloud',
    runId: '4242',
    runAttempt: '1',
    token: 't',
    tree: TREE,
    inventory: miniInventory({ web: ['web-shard-1'] }),
    scriptCommands: {},
    mode: 'replay',
    run: { head_sha: SHA, name: 'CI' },
    jobs: [web],
    fetchImpl: async () => {
      throw new Error('https://storage.example.test/?sig=hunter2');
    },
  });
  assert.deepEqual(observation.logs, {
    [web.id]: { available: false, reason: 'log-download-failed' },
  });
  assert.equal('missingObligations' in observation, false);
  const verdict = reconcileFullRun(observation);
  assert.ok(!`${formatVerdictRecord(verdict)}${formatVerdictSummary(verdict)}`.includes('hunter2'));
});

test('job log redirects accept only storage subdomains without credentials or ports', async () => {
  const follow = location => {
    const seen = [];
    return fetchJobLog({
      repo: 'Kilo-Org/cloud',
      jobId: 42,
      token: 'stub-token',
      fetchImpl: async url => {
        seen.push(String(url));
        return seen.length === 1
          ? new Response(null, { status: 302, headers: { location } })
          : new Response('log body');
      },
    });
  };
  for (const host of [
    'productionresultssa4.blob.core.windows.net',
    'pipelines.actions.githubusercontent.com',
  ]) {
    assert.equal((await follow(`https://${host}/log`)).text, 'log body');
  }
  for (const location of [
    'https://blob.core.windows.net/log',
    'https://actions.githubusercontent.com/log',
    'https://evilblob.core.windows.net/log',
    'https://store.blob.core.windows.net.example.test/log',
    Object.assign(new URL('https://store.blob.core.windows.net/log'), { username: 'u' }).href,
    Object.assign(new URL('https://store.blob.core.windows.net/log'), { password: 'p' }).href,
    'https://store.blob.core.windows.net:8443/log',
  ]) {
    await assert.rejects(follow(location), /not allowed/, location);
  }
});

test('a green job with a final failed record and no failed step is red', () => {
  nextJobId = 3900;
  const web = job('web-test (1/1)');
  const verdict = observe({
    inventory: miniInventory({ web: ['web-shard-1'] }),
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

test('an unavailable web log is inconclusive', () => {
  nextJobId = 3925;
  const web = job('web-test (1/1)');
  const verdict = observe({
    inventory: miniInventory({ web: ['web-shard-1'] }),
    jobs: [web],
    logs: { [web.id]: { available: false, reason: 'log expired' } },
  });
  assert.equal(verdict.verdict, 'inconclusive');
});

test('an unavailable cloud agent log is inconclusive', () => {
  nextJobId = 3950;
  const agent = job('cloud-agent-next (other)');
  const verdict = observe({
    inventory: miniInventory({ 'cloud-agent': ['other'] }, ['other']),
    jobs: [agent],
    logs: { [agent.id]: { available: false, reason: 'log expired' } },
  });
  assert.equal(verdict.verdict, 'inconclusive');
});

test('the live cli path binds the run to the Actions environment', async () => {
  const verdict = await runFullVerdictCli({
    argv: ['--run-id', '9999', '--tree', TREE, '--firewall-configured', 'true'],
    env: { GITHUB_RUN_ID: '4242' },
    stdout: { write: () => {} },
  });
  assert.equal(verdict.verdict, 'inconclusive');
  assert.match(verdict.reasons.join(','), /error:environment-mismatch/);
});

test('the live cli path rejects replay-only flags', async () => {
  const chunks = [];
  const verdict = await runFullVerdictCli({
    argv: [
      '--run-id',
      '4242',
      '--tree',
      TREE,
      '--firewall-configured',
      'true',
      '--trust-tree=true',
    ],
    env: {},
    stdout: { write: text => chunks.push(text) },
  });
  assert.equal(verdict.verdict, 'inconclusive');
  assert.match(verdict.reasons.join(','), /error:mode-mismatch/);
  assert.match(chunks.join(''), /^full-verdict \{/);
});

test('record frames, wrapper attempts, execution steps, and one run attempt per log are enforced', () => {
  nextJobId = 4100;
  const inventory = miniInventory({ web: ['web-shard-1'] });
  const run = (text, steps = [['Run web tests']]) => {
    const web = job('web-test (1/1)', 'success', steps);
    return observe({
      inventory,
      jobs: [web],
      logs: { [web.id]: { available: true, text } },
    });
  };
  const good = webLog(1);
  assert.equal(run(good).verdict, 'complete-green');
  const lines = good.split('\n');
  const dupHeader = run([lines[0], ...lines].join('\n'));
  assert.equal(dupHeader.verdict, 'inconclusive');
  const dupTrailer = run([...lines, lines.at(-1)].join('\n'));
  assert.equal(dupTrailer.verdict, 'inconclusive');
  const colored = run([`${lines[0]}\x1b[0m`, ...lines].join('\n'));
  assert.equal(colored.verdict, 'inconclusive');
  assert.match(colored.samples.inconclusive.items.join(','), /record-duplicate-frame/);
  const attempt3 = run(
    webLog(1, {
      rows: [
        {
          ...passedFile('apps/web/src/a.test.ts'),
          status: 'failed',
          failureFingerprint: 'c'.repeat(64),
        },
        {
          ...passedFile('apps/web/src/a.test.ts'),
          attempt: 2,
          status: 'skipped',
          recovery: 'inconclusive',
        },
        { ...passedFile('apps/web/src/a.test.ts'), attempt: 3, recovery: 'recovered' },
      ],
    })
  );
  assert.equal(attempt3.verdict, 'inconclusive');
  const noStep = run(good, [['Run web tests', 'skipped']]);
  assert.equal(noStep.verdict, 'incomplete');
  const carriedWeb = job('web-test (1/1)', 'success', null, {
    run_attempt: 2,
    started_at: '2026-12-28T13:03:56Z',
  });
  const twoAttempts = observe({
    inventory,
    candidate: { ...CANDIDATE, runAttempt: '2' },
    jobs: [carriedWeb],
    logs: {
      [carriedWeb.id]: {
        available: true,
        text: `${webLog(1, { runAttempt: '1' })}\n${recordLog({
          job: 'web-test',
          shard: '1',
          project: 'apps/web',
          runner: 'jest',
          commandId: 'web-test:apps/web:1:attempt2',
          runAttempt: '2',
          rows: [passedFile('apps/web/src/other.test.ts')],
        })}`,
      },
    },
  });
  assert.equal(twoAttempts.verdict, 'inconclusive');
  assert.match(twoAttempts.samples.inconclusive.items.join(','), /record-run-attempt-mixed/);
  const failedWins = () => {
    const web = job('web-test (1/1)', 'success', [['Run web tests']]);
    return observe({
      inventory,
      jobs: [web],
      logs: {
        [web.id]: {
          available: true,
          text: webLog(1, {
            rows: [
              { ...passedFile('apps/web/src/a.test.ts'), recovery: 'persistent' },
              {
                ...passedFile('apps/web/src/b.test.ts'),
                status: 'failed',
                failureFingerprint: 'c'.repeat(64),
              },
            ],
          }),
        },
      },
    });
  };
  assert.equal(failedWins().verdict, 'red');
});

test('control jobs bind to their qualifier and the changes row is unique', () => {
  nextJobId = 4200;
  const inventory = miniInventory({ dedicated: ['format-check'] });
  const format = () => job('format-check', 'success', [['Format check']]);
  const twoChanges = observe({
    inventory,
    mode: 'enforce',
    jobs: [
      format(),
      job('changes', 'success', []),
      job('changes', 'success', [[FULL_SELECTION_STEP]]),
    ],
  });
  assert.equal(twoChanges.verdict, 'incomplete');
  const otherCaller = observe({
    inventory,
    mode: 'enforce',
    extensionQualifier: 'extension-full',
    jobs: [format(), job('extension-full / changes', 'success', [[FULL_SELECTION_STEP]])],
  });
  assert.equal(otherCaller.verdict, 'incomplete');
  assert.ok(otherCaller.inventoryProblems.includes('full-selection-unproven'));
  const dupStep = observe({
    inventory,
    jobs: [job('format-check', 'success', [['Format check'], ['Format check', 'skipped']])],
  });
  assert.equal(dupStep.verdict, 'incomplete');
  const wrongQualifierControl = observe({
    inventory,
    jobs: [format(), job('mobile-full / test', 'failure')],
  });
  assert.equal(wrongQualifierControl.verdict, 'red');
});

test('the stdout record neutralizes runner command markers and diagnostics stay coded', async () => {
  nextJobId = 4300;
  const verdict = observe({
    inventory: miniInventory({ dedicated: ['format-check'] }),
    jobs: [
      job('format-check', 'success', [['Format check']]),
      job('odd ##[group] ::warning:: job'),
    ],
  });
  const record = formatVerdictRecord(verdict);
  assert.ok(!record.includes('##['));
  assert.ok(!record.includes('"::'));
  const parsed = JSON.parse(record.slice('full-verdict '.length));
  assert.match(parsed.samples.unexpected.items.join(','), /##\[group\]/);
  const failed = await runFullVerdictCli({
    argv: ['--run-id', '4242', '--tree', TREE, '--mode', 'enforce'],
    env: {},
    stdout: { write: () => {} },
  });
  assert.match(failed.reasons.join(','), /^error:[a-z-]+$/);
});

test('reusable-workflow jobs keep their identity under a ci qualifier', () => {
  nextJobId = 4400;
  const inventory = miniInventory({
    dedicated: ['format-check', 'vercel-firewall-rules'],
  });
  const verdict = observe({
    inventory,
    ciQualifier: 'ci',
    jobs: [
      job('ci / format-check', 'success', [['Format check']]),
      job('ci / vercel-firewall-rules / verify'),
      job('ci / uts-migrations / migrate', null, [], { status: 'queued' }),
    ],
  });
  assert.equal(verdict.verdict, 'complete-green');
});

test('job log redirect carries no token and the byte cap holds', async () => {
  const seen = [];
  const bigBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(500)));
      controller.close();
    },
  });
  const fetchImpl = async (url, options = {}) => {
    seen.push({ url: String(url), options });
    if (seen.length === 1) {
      return {
        status: 302,
        ok: false,
        headers: new Headers({
          location: 'https://pipelines.actions.githubusercontent.com/log.txt',
        }),
      };
    }
    return { status: 200, ok: true, headers: new Headers(), body: bigBody };
  };
  const log = await fetchJobLog({
    repo: 'Kilo-Org/cloud',
    jobId: 42,
    token: 'stub-token',
    fetchImpl,
    maxBytes: 100,
  });
  assert.equal(log.available, true);
  assert.equal(log.truncated, true);
  assert.ok(Buffer.byteLength(log.text, 'utf8') <= 100);
  assert.equal(seen.length, 2);
  assert.match(seen[0].options.headers.Authorization, /Bearer stub-token/);
  const secondHeaders = JSON.stringify(seen[1].options.headers ?? {});
  assert.ok(!secondHeaders.includes('stub-token'));
  assert.ok(!/authorization/i.test(secondHeaders));
  assert.equal(seen[1].options.redirect, 'manual');
  const httpFetch = async url => {
    if (String(url).includes('api.github.com')) {
      return {
        status: 302,
        ok: false,
        headers: new Headers({ location: 'http://storage.example.test/log.txt' }),
      };
    }
    throw new Error('must not fetch http location');
  };
  await assert.rejects(
    fetchJobLog({ repo: 'Kilo-Org/cloud', jobId: 42, token: 'stub-token', fetchImpl: httpFetch }),
    /https/
  );
  const evilFetch = async url => {
    if (String(url).includes('api.github.com')) {
      return {
        status: 302,
        ok: false,
        headers: new Headers({ location: 'https://169.254.169.254/latest/meta-data' }),
      };
    }
    throw new Error('must not fetch a disallowed host');
  };
  await assert.rejects(
    fetchJobLog({ repo: 'Kilo-Org/cloud', jobId: 42, token: 'stub-token', fetchImpl: evilFetch }),
    /host not allowed/
  );
});

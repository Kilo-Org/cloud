// Tests the four-script allowlist, strict argument grammar, preflight validation, lease and job
// deadline reservation, refusal codes, structured counts-only parsing, and the absence of any raw
// child or operator input in logs, summaries, or artifacts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  buildCommand,
  installFilters,
  OperatorArgumentError,
  SCRIPT_IDS,
  SCRIPTS,
} from './prod-operator/registry.mjs';
import { HTTP_OP_IDS, HTTP_OPS } from './prod-operator/http-ops.mjs';

const runner = fileURLToPath(new URL('./prod-operator/run.mjs', import.meta.url));
const workflow = load(
  readFileSync(new URL('../.github/workflows/prod-operator-script.yml', import.meta.url), 'utf8')
);
const LEASE_ID = '11111111-2222-4333-8444-555555555555';
const RO_ROLE = 'kilo_ro_123456789_ab12cd34ef56';
const OP_ROLE = 'kilo_op_123456789_ab12cd34ef56';
const PASSWORD = 'lease-password-0123456789abcdef';
const RO_URL = `postgresql://${RO_ROLE}:${PASSWORD}@db.example.test:5432/postgres?sslmode=verify-full`;
const OP_URL = `postgresql://${OP_ROLE}:${PASSWORD}@db.example.test:5432/postgres?sslmode=verify-full`;
const SECRET = 'raw-child-secret-0123456789';

const STUB_PNPM = `#!/usr/bin/env bash
printf '%s' "$STUB_STDOUT"
printf '%s' "$STUB_STDERR" >&2
printf '%s\\n' "$*" >>"$STUB_ARGV_FILE"
exit "\${STUB_EXIT:-0}"
`;

function runCli(args, overrides = {}) {
  const { summaryIsDirectory = false, env: explicitEnv, ...flatEnv } = overrides;
  const envOverrides = explicitEnv ?? flatEnv;
  const dir = mkdtempSync(join(tmpdir(), 'prod-operator-test-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pnpm'), STUB_PNPM);
    chmodSync(join(bin, 'pnpm'), 0o755);
    const stepSummary = join(dir, 'step-summary.md');
    const argvFile = join(dir, 'argv.log');
    writeFileSync(stepSummary, '');
    writeFileSync(argvFile, '');
    if (summaryIsDirectory === true) {
      mkdirSync(join(dir, 'operator-run-summary.json'));
    }
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: process.env.HOME,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: stepSummary,
      STUB_ARGV_FILE: argvFile,
      ...envOverrides,
    };
    const result = spawnSync(process.execPath, [runner, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env,
    });
    const summaryPath = join(dir, 'operator-run-summary.json');
    const summaryFile =
      existsSync(summaryPath) && statSync(summaryPath).isFile()
        ? JSON.parse(readFileSync(summaryPath, 'utf8'))
        : null;
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: summaryFile,
      summaryIsDirectory: existsSync(summaryPath) && statSync(summaryPath).isDirectory(),
      stepSummary: readFileSync(stepSummary, 'utf8'),
      argv: readFileSync(argvFile, 'utf8'),
      leftoverState: readdirSync(dir).filter(name => name.startsWith('prod-operator-state-')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function leaseEnv(lane, extra = {}) {
  return {
    DATABASE_URL: lane === 'read' ? RO_URL : OP_URL,
    DB_LEASE_ID: LEASE_ID,
    DB_LEASE_TARGET: lane === 'read' ? 'app-readonly' : 'app-dml',
    DB_LEASE_ROLE_NAME: lane === 'read' ? RO_ROLE : OP_ROLE,
    DB_LEASE_EXPIRES_AT: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    DB_LEASE_TTL_SECONDS: '300',
    DB_LEASE_STATEMENT_TIMEOUT_MS: '120000',
    ...extra,
  };
}

function deadline(ms = 20 * 60 * 1000) {
  return String(Date.now() + ms);
}

function args(scriptId, mode, lane, argsJson = '[]', extra = []) {
  return [
    '--script-id',
    scriptId,
    '--mode',
    mode,
    '--lane',
    lane,
    '--args-json',
    argsJson,
    '--statement-timeout-ms',
    '120000',
    '--lease-ttl-seconds',
    '300',
    '--reason',
    'test run',
    '--job-deadline-ms',
    deadline(),
    ...extra,
  ];
}

test('the workflow choices are the registry ids, in order', () => {
  assert.deepEqual(SCRIPT_IDS, [
    'check-production-db-startup',
    'notify-auto-routing-pool-users-dry-run',
    'revoke-device-sessions-for-secret-rotation',
    'backfill-free-trial-end-at',
    'cleanup-stale-membership-removals',
    'bind-directory-root-organization',
  ]);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.script_id.options, [
    ...SCRIPT_IDS,
    ...HTTP_OP_IDS,
  ]);
  assert.deepEqual(Object.keys(SCRIPTS), SCRIPT_IDS);
  const allHttpOpsJson = JSON.stringify(HTTP_OP_IDS);
  const applyHttpOpsJson = JSON.stringify(HTTP_OP_IDS.filter(id => HTTP_OPS[id].allowApply));
  for (const jobName of ['run-read-only', 'run-write']) {
    assert.ok(
      workflow.jobs[jobName].if.includes(
        `!contains(fromJSON('${allHttpOpsJson}'), inputs.script_id)`
      ),
      jobName
    );
  }
  assert.ok(
    workflow.jobs['run-http-read'].if.includes(
      `contains(fromJSON('${allHttpOpsJson}'), inputs.script_id)`
    )
  );
  assert.ok(
    workflow.jobs['run-http-write'].if.includes(
      `contains(fromJSON('${applyHttpOpsJson}'), inputs.script_id)`
    )
  );
});

test('only the 72-hour manual HTTP operator lanes stay on Blacksmith runners', () => {
  for (const jobName of ['run-http-read', 'run-http-write']) {
    assert.equal(workflow.jobs[jobName]['runs-on'], 'blacksmith-2vcpu-ubuntu-2404', jobName);
    assert.equal(workflow.jobs[jobName]['timeout-minutes'], 4320, jobName);
  }
  for (const [jobName, timeout] of [
    ['run-read-only', 30],
    ['run-write', 30],
    ['reject-unsupported-http-apply', 5],
  ]) {
    assert.equal(
      workflow.jobs[jobName]['runs-on'],
      "${{ vars.RUNNER_DEFAULT_LABEL || 'blacksmith-2vcpu-ubuntu-2404-arm' }}",
      jobName
    );
    assert.equal(workflow.jobs[jobName]['timeout-minutes'], timeout, jobName);
  }
});

test('the workflow records the deadline first, preflights before the lease, and uploads strictly', () => {
  assert.deepEqual(workflow.permissions, {});
  assert.doesNotMatch(JSON.stringify(workflow), /\$\{\{\s*secrets\./);
  for (const [jobName, target] of [
    ['run-read-only', 'app-readonly'],
    ['run-write', 'app-dml'],
  ]) {
    const job = workflow.jobs[jobName];
    const steps = job.steps;
    assert.equal(steps[0].name, 'Record job deadline');
    assert.match(steps[0].run, /JOB_DEADLINE_MS/);
    assert.match(steps[0].run, /date \+%s/);
    assert.match(steps[0].run, /26 \* 60 \* 1000/);

    const byName = name => steps.find(step => step.name === name);
    for (const name of [
      'Checkout code',
      'Preflight operator script inputs',
      'Install dependencies',
      'Issue DB operator lease from STS',
    ]) {
      assert.equal(byName(name)['timeout-minutes'], 5, name);
    }

    const preflightIndex = steps.findIndex(step => step.id === 'preflight');
    const leaseIndex = steps.findIndex(step => step.id === 'db-lease');
    assert.ok(preflightIndex !== -1 && leaseIndex !== -1 && preflightIndex < leaseIndex);
    assert.match(byName('Preflight operator script inputs').run, /--preflight/);

    const install = byName('Install dependencies');
    assert.match(install.run, /--ignore-scripts/);
    assert.match(
      install.run,
      /env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u GITHUB_TOKEN/
    );
    assert.match(install.run, /read -ra install_args/);
    assert.doesNotMatch(install.run, /\$\{\{/);
    assert.equal(install.env.INSTALL_ARGS, '${{ steps.preflight.outputs.args }}');

    const lease = byName('Issue DB operator lease from STS');
    assert.equal(lease.with.target, target);
    const run = byName('Run operator script');
    assert.match(run.run, /--job-deadline-ms "\$JOB_DEADLINE_MS"/);
    for (const key of [
      'DB_LEASE_ID',
      'DB_LEASE_TARGET',
      'DB_LEASE_ROLE_NAME',
      'DB_LEASE_EXPIRES_AT',
      'DB_LEASE_TTL_SECONDS',
      'DB_LEASE_STATEMENT_TIMEOUT_MS',
    ]) {
      assert.ok(run.env[key] !== undefined, key);
    }
    const revokeIndex = steps.findIndex(step => step.name === 'Revoke DB operator lease');
    const uploadIndex = steps.findIndex(step => step.name === 'Upload operator run summary');
    assert.ok(revokeIndex !== -1 && uploadIndex !== -1 && revokeIndex < uploadIndex);
    assert.equal(steps[revokeIndex].with['fail-on-unconfirmed-revoke'], 'true');
    assert.equal(steps[revokeIndex].with['max-total-seconds'], '120');
    assert.equal(steps[uploadIndex].if, "always() && steps.db-lease.outputs.LEASE_ID != ''");
    assert.equal(steps[uploadIndex].with['if-no-files-found'], 'error');
  }
});

test('preflight prints the selected script workspace install filters without a lease', () => {
  const db = runCli(['--preflight', ...args('check-production-db-startup', 'dry-run', 'read')]);
  assert.equal(db.status, 0, db.stderr);
  assert.equal(db.stdout.trim(), 'args=--filter @kilocode/db... --filter kilocode-monorepo');
  assert.equal(db.argv, '');
  assert.equal(db.summary, null);

  const web = runCli(['--preflight', ...args('backfill-free-trial-end-at', 'apply', 'write')]);
  assert.equal(web.status, 0, web.stderr);
  assert.equal(web.stdout.trim(), 'args=--filter web... --filter kilocode-monorepo');

  const outputFile = join(mkdtempSync(join(tmpdir(), 'prod-operator-output-')), 'out');
  try {
    writeFileSync(outputFile, '');
    const written = runCli(
      ['--preflight', ...args('backfill-free-trial-end-at', 'apply', 'write')],
      {
        env: { GITHUB_OUTPUT: outputFile },
      }
    );
    assert.equal(written.status, 0, written.stderr);
    assert.equal(written.stdout, '');
    assert.equal(
      readFileSync(outputFile, 'utf8'),
      'args=--filter web... --filter kilocode-monorepo\n'
    );
  } finally {
    rmSync(outputFile, { force: true });
  }

  assert.deepEqual(installFilters('check-production-db-startup'), [
    '--filter',
    '@kilocode/db...',
    '--filter',
    'kilocode-monorepo',
  ]);
});

test('preflight rejects every invalid input before a lease can be minted', () => {
  const cases = [
    ['--script-id', 'not-a-script'],
    ['--mode', 'apply'],
    ['--lane', 'write'],
    ['--statement-timeout-ms', '4999'],
    ['--lease-ttl-seconds', '299'],
    ['--reason', 'bad\nreason'],
    ['--job-deadline-ms', 'not-a-number'],
  ];
  for (const [flag, value] of cases) {
    const list = args('check-production-db-startup', 'dry-run', 'read');
    list[list.indexOf(flag) + 1] = value;
    const result = runCli(['--preflight', ...list]);
    assert.equal(result.status, 1, `${flag} ${value}`);
    assert.match(result.stderr, /^prod-operator: refused \([a-z_]+\)$/m);
    assert.equal(result.argv, '');
  }

  const mismatched = runCli([
    '--preflight',
    ...args('revoke-device-sessions-for-secret-rotation', 'apply', 'read', '[]'),
  ]);
  assert.equal(mismatched.status, 1);
  assert.match(mismatched.stderr, /refused \(mode_lane_mismatch\)/);

  const badArgs = runCli([
    '--preflight',
    ...args('check-production-db-startup', 'dry-run', 'read', '{}'),
  ]);
  assert.equal(badArgs.status, 1);
  assert.match(badArgs.stderr, /refused \(args_not_array\)/);

  const undispatched = runCli([
    '--preflight',
    ...args('notify-auto-routing-pool-users-dry-run', 'dry-run', 'read', '[]'),
  ]);
  assert.equal(undispatched.status, 1);
  assert.match(undispatched.stderr, /refused \(missing_required_flag\)/);
});

test('enforces each script argument grammar with real calendar dates', () => {
  const cases = [
    () => buildCommand('check-production-db-startup', 'dry-run', ['--send']),
    () => buildCommand('check-production-db-startup', 'dry-run', ['positional']),
    () => buildCommand('notify-auto-routing-pool-users-dry-run', 'dry-run', []),
    () =>
      buildCommand('notify-auto-routing-pool-users-dry-run', 'dry-run', [
        '--cutover-at',
        '2099-01-01T00:00:00.000Z',
        '--state-dir',
        '/tmp/x',
      ]),
    () =>
      buildCommand(
        'notify-auto-routing-pool-users-dry-run',
        'dry-run',
        ['--cutover-at', 'not-a-date'],
        {
          stateDir: '/tmp/state',
        }
      ),
    () =>
      buildCommand(
        'notify-auto-routing-pool-users-dry-run',
        'dry-run',
        ['--cutover-at', '2026-02-30T00:00:00Z'],
        { stateDir: '/tmp/state' }
      ),
    () => buildCommand('backfill-free-trial-end-at', 'apply', ['[extra]']),
    () => buildCommand('revoke-device-sessions-for-secret-rotation', 'dry-run', []),
    () =>
      buildCommand('revoke-device-sessions-for-secret-rotation', 'apply', [
        '--created-before=2026-01-01T00:00:00Z',
        '--execute',
      ]),
  ];
  for (const [index, run] of cases.entries()) {
    assert.throws(run, OperatorArgumentError, `case ${index}`);
  }

  for (const impossible of [
    '2026-02-29T00:00:00Z',
    '2026-02-30T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:00:60Z',
    '2026-01-01T00:00:00+24:00',
  ]) {
    assert.throws(
      () =>
        buildCommand('revoke-device-sessions-for-secret-rotation', 'dry-run', [
          `--created-before=${impossible}`,
        ]),
      OperatorArgumentError,
      impossible
    );
  }
  assert.deepEqual(
    buildCommand('revoke-device-sessions-for-secret-rotation', 'dry-run', [
      '--created-before=2024-02-29T12:00:00Z',
    ]),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts',
      '--created-before=2024-02-29T12:00:00Z',
    ]
  );
});

test('accepts the documented grammar and emits single-token flags', () => {
  assert.deepEqual(
    buildCommand(
      'notify-auto-routing-pool-users-dry-run',
      'dry-run',
      ['--cutover-at', '2099-01-01T00:00:00.000Z'],
      { stateDir: '/tmp/state' }
    ),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/notify-auto-routing-pool-users.ts',
      '--cutover-at',
      '2099-01-01T00:00:00.000Z',
      '--state-dir',
      '/tmp/state',
    ]
  );
  assert.deepEqual(
    buildCommand('revoke-device-sessions-for-secret-rotation', 'apply', [
      '--created-before=2026-01-01T00:00:00Z',
      '--batch-size=250',
    ]),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts',
      '--created-before=2026-01-01T00:00:00Z',
      '--batch-size=250',
      '--require-realtime-close',
      '--execute',
      '--yes',
    ]
  );
});

test('apply always forces --require-realtime-close exactly once; dry-run does not', () => {
  const withoutFlag = buildCommand('revoke-device-sessions-for-secret-rotation', 'apply', [
    '--created-before=2026-01-01T00:00:00Z',
  ]);
  assert.equal(withoutFlag.filter(arg => arg === '--require-realtime-close').length, 1);

  const withFlag = buildCommand('revoke-device-sessions-for-secret-rotation', 'apply', [
    '--created-before=2026-01-01T00:00:00Z',
    '--require-realtime-close',
  ]);
  assert.equal(withFlag.filter(arg => arg === '--require-realtime-close').length, 1);

  const dryRun = buildCommand('revoke-device-sessions-for-secret-rotation', 'dry-run', [
    '--created-before=2026-01-01T00:00:00Z',
  ]);
  assert.equal(dryRun.filter(arg => arg === '--require-realtime-close').length, 0);
});

test('refuses mode/lane mismatches and lease values that do not match the lane', () => {
  assert.equal(runCli(args('check-production-db-startup', 'apply', 'read')).status, 1);
  assert.equal(runCli(args('backfill-free-trial-end-at', 'dry-run', 'read')).status, 1);

  const applyOnRead = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'apply',
      'read',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z'])
    ),
    leaseEnv('read')
  );
  assert.equal(applyOnRead.status, 1);
  assert.match(applyOnRead.stderr, /refused \(mode_lane_mismatch\)/);
  const dryOnWrite = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'dry-run',
      'write',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z'])
    ),
    leaseEnv('write')
  );
  assert.equal(dryOnWrite.status, 1);
  assert.match(dryOnWrite.stderr, /refused \(mode_lane_mismatch\)/);

  const target = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_TARGET: 'app-dml' },
  });
  assert.equal(target.status, 1);
  assert.equal(target.summary?.status, 'refused');
  assert.equal(target.summary?.refusalCode, 'lease_target_invalid');
  assert.equal(target.argv, '');

  const prefix = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_ROLE_NAME: 'kilo_mig_123456789_ab12cd34ef56' },
  });
  assert.equal(prefix.status, 1);
  assert.equal(prefix.summary?.refusalCode, 'lease_role_invalid');

  const username = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: {
      ...leaseEnv('read'),
      DATABASE_URL: RO_URL.replace(RO_ROLE, 'kilo_ro_999999999_ab12cd34ef56'),
    },
  });
  assert.equal(username.status, 1);
  assert.equal(username.summary?.refusalCode, 'database_url_role_mismatch');

  const expired = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_EXPIRES_AT: new Date(Date.now() + 20_000).toISOString() },
  });
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /refused \(lease_too_close_to_expiry\)/);
  assert.equal(expired.summary?.status, 'refused');
  assert.deepEqual(expired.leftoverState, []);

  const bigTtl = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_TTL_SECONDS: '600' },
  });
  assert.equal(bigTtl.status, 1);
  assert.match(bigTtl.stderr, /refused \(lease_ttl_above_request\)/);
  assert.equal(bigTtl.summary?.status, 'refused');

  const bigTimeout = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_STATEMENT_TIMEOUT_MS: '600000' },
  });
  assert.equal(bigTimeout.status, 1);
  assert.match(bigTimeout.stderr, /refused \(lease_timeout_above_request\)/);
});

test('refuses when either the lease or the job deadline is too close', () => {
  const jobSoon = runCli(
    [
      '--script-id',
      'check-production-db-startup',
      '--mode',
      'dry-run',
      '--lane',
      'read',
      '--args-json',
      '[]',
      '--statement-timeout-ms',
      '120000',
      '--lease-ttl-seconds',
      '300',
      '--reason',
      'test run',
      '--job-deadline-ms',
      deadline(60_000),
    ],
    leaseEnv('read')
  );
  assert.equal(jobSoon.status, 1);
  assert.match(jobSoon.stderr, /refused \(job_deadline_too_close\)/);
  assert.equal(jobSoon.summary?.refusalCode, 'job_deadline_too_close');
  assert.equal(jobSoon.summary?.lease?.leaseId, LEASE_ID);
  assert.equal(jobSoon.argv, '');

  const leaseSoon = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_EXPIRES_AT: new Date(Date.now() + 200_000).toISOString() },
  });
  assert.equal(leaseSoon.status, 1);
  assert.match(leaseSoon.stderr, /refused \(lease_too_close_to_expiry\)/);
  assert.equal(leaseSoon.summary?.lease?.leaseId, LEASE_ID);
});

test('reserves four minutes before both the lease expiry and the job deadline', () => {
  // 239s ahead passes a three-minute reservation but not the four-minute one the bounded revoke
  // and summary upload need.
  const tightLease = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), DB_LEASE_EXPIRES_AT: new Date(Date.now() + 239_000).toISOString() },
  });
  assert.equal(tightLease.status, 1);
  assert.match(tightLease.stderr, /refused \(lease_too_close_to_expiry\)/);
  assert.equal(tightLease.summary?.refusalCode, 'lease_too_close_to_expiry');
  assert.equal(tightLease.summary?.lease?.leaseId, LEASE_ID);

  const tightJob = runCli(
    [
      '--script-id',
      'check-production-db-startup',
      '--mode',
      'dry-run',
      '--lane',
      'read',
      '--args-json',
      '[]',
      '--statement-timeout-ms',
      '120000',
      '--lease-ttl-seconds',
      '300',
      '--reason',
      'test run',
      '--job-deadline-ms',
      String(Date.now() + 239_000),
    ],
    leaseEnv('read')
  );
  assert.equal(tightJob.status, 1);
  assert.match(tightJob.stderr, /refused \(job_deadline_too_close\)/);
  assert.equal(tightJob.summary?.refusalCode, 'job_deadline_too_close');
  assert.equal(tightJob.summary?.lease?.leaseId, LEASE_ID);
});

test('rejects a future --created-before during preflight and in the builder', () => {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const preflight = runCli([
    '--preflight',
    ...args(
      'revoke-device-sessions-for-secret-rotation',
      'dry-run',
      'read',
      JSON.stringify([`--created-before=${future}`])
    ),
  ]);
  assert.equal(preflight.status, 1);
  assert.match(preflight.stderr, /refused \(created_before_not_past\)/);
  assert.equal(preflight.argv, '');
  assert.equal(preflight.summary, null);

  // The boundary is the caller's clock, so a cutoff equal to now is accepted.
  const nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  assert.throws(
    () =>
      buildCommand(
        'revoke-device-sessions-for-secret-rotation',
        'dry-run',
        ['--created-before=2026-01-01T00:00:01.000Z'],
        { nowMs }
      ),
    OperatorArgumentError
  );
  assert.deepEqual(
    buildCommand(
      'revoke-device-sessions-for-secret-rotation',
      'dry-run',
      ['--created-before=2026-01-01T00:00:00.000Z'],
      { nowMs }
    ),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts',
      '--created-before=2026-01-01T00:00:00.000Z',
    ]
  );
});

test('an execution-mode refusal after the lease writes the correlated summary', () => {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const futureCutoff = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'dry-run',
      'read',
      JSON.stringify([`--created-before=${future}`])
    ),
    leaseEnv('read')
  );
  assert.equal(futureCutoff.status, 1);
  assert.match(futureCutoff.stderr, /refused \(created_before_not_past\)/);
  assert.equal(futureCutoff.summary?.status, 'refused');
  assert.equal(futureCutoff.summary?.refusalCode, 'created_before_not_past');
  assert.equal(futureCutoff.summary?.lease?.leaseId, LEASE_ID);
  assert.equal(futureCutoff.summary?.lease?.target, 'app-readonly');
  assert.equal(futureCutoff.argv, '');

  const badReasonArgs = args('check-production-db-startup', 'dry-run', 'read');
  badReasonArgs[badReasonArgs.indexOf('--reason') + 1] = 'bad\nreason';
  const badReason = runCli(badReasonArgs, leaseEnv('read'));
  assert.equal(badReason.status, 1);
  assert.match(badReason.stderr, /refused \(invalid_reason\)/);
  assert.equal(badReason.summary?.status, 'refused');
  assert.equal(badReason.summary?.refusalCode, 'invalid_reason');
  assert.equal(badReason.summary?.lease?.leaseId, LEASE_ID);

  // A malformed flag fails before validation, but the issued lease still names the artifact.
  const badFlag = runCli(
    [...args('check-production-db-startup', 'dry-run', 'read'), '--send'],
    leaseEnv('read')
  );
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /refused \(invalid_flag\)/);
  assert.equal(badFlag.summary?.status, 'refused');
  assert.equal(badFlag.summary?.refusalCode, 'invalid_flag');
  assert.equal(badFlag.summary?.lease?.leaseId, LEASE_ID);
  assert.equal(badFlag.argv, '');
});

test('--summary-file moves the artifact and rejects an unsafe path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prod-operator-summary-'));
  try {
    const target = join(dir, 'custom-summary.json');
    const result = runCli(
      [...args('check-production-db-startup', 'dry-run', 'read'), '--summary-file', target],
      {
        env: {
          ...leaseEnv('read'),
          STUB_STDOUT: 'Production database startup smoke check passed.\n',
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.summary, null);
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).status, 'ran');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const empty = runCli(
    [...args('check-production-db-startup', 'dry-run', 'read'), '--summary-file', ''],
    leaseEnv('read')
  );
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /refused \(missing_flag_value\)/);

  const control = runCli(
    [...args('check-production-db-startup', 'dry-run', 'read'), '--summary-file', 'bad\u0001path'],
    leaseEnv('read')
  );
  assert.equal(control.status, 1);
  assert.match(control.stderr, /refused \(invalid_summary_file\)/);
});

test('check-production-db-startup reports a parsed pass and never replays child output', () => {
  const env = {
    ...leaseEnv('read'),
    STUB_STDOUT: `Production database startup smoke check passed.\n${SECRET}\n`,
  };
  const result = runCli(args('check-production-db-startup', 'dry-run', 'read'), env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.result, { checkPassed: true });
  assert.equal(result.summary.parseStatus, 'parsed');
  assert.equal(result.summary.lease.leaseId, LEASE_ID);
  assert.equal(result.summary.lease.target, 'app-readonly');
  assert.equal(result.summary.lease.roleName, RO_ROLE);
  assert.equal(result.summary.lease.effectiveTtlSeconds, 300);
  assert.equal(result.summary.lease.effectiveStatementTimeoutMs, 120000);
  assert.equal(result.summary.lease.expiresAt, new Date(env.DB_LEASE_EXPIRES_AT).toISOString());
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  const combined = JSON.stringify(result.summary) + result.stepSummary;
  assert.ok(!combined.includes(SECRET));
  assert.ok(!combined.includes('Production database startup smoke check passed'));
});

test('notify allocates a private state dir, parses allowlisted counts, and deletes the dir', () => {
  const payload = {
    mode: 'dry-run',
    cutoverAt: '2099-01-01T00:00:00.000Z',
    recipients: 4,
    unreachable: 1,
    routers: 2,
    sent: 0,
    skipped: 0,
    notSent: 0,
    ambiguous: 0,
    remaining: 4,
    failed: 0,
    followupRequired: 0,
    targetStatuses: [{ targetHash: SECRET }],
    secretExtra: SECRET,
  };
  const result = runCli(
    args(
      'notify-auto-routing-pool-users-dry-run',
      'dry-run',
      'read',
      JSON.stringify(['--cutover-at', '2099-01-01T00:00:00.000Z'])
    ),
    { env: { ...leaseEnv('read'), STUB_STDOUT: `${JSON.stringify(payload)}\n` } }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.result, {
    mode: 'dry-run',
    cutoverAt: '2099-01-01T00:00:00.000Z',
    recipients: 4,
    unreachable: 1,
    routers: 2,
    sent: 0,
    skipped: 0,
    notSent: 0,
    ambiguous: 0,
    remaining: 4,
    failed: 0,
    followupRequired: 0,
  });
  assert.ok(!JSON.stringify(result.summary).includes(SECRET));
  assert.ok(!result.stepSummary.includes(SECRET));
  assert.match(result.argv, /--state-dir \/.*prod-operator-state-/);
  assert.deepEqual(result.leftoverState, []);
});

test('notify refuses a summary whose counts or cutover are not validated values', () => {
  const basePayload = {
    mode: 'dry-run',
    cutoverAt: '2099-01-01T00:00:00.000Z',
    recipients: 4,
    unreachable: 1,
    routers: 2,
    sent: 0,
    skipped: 0,
    notSent: 0,
    ambiguous: 0,
    remaining: 4,
    failed: 0,
    followupRequired: 0,
  };
  const notifyArgs = args(
    'notify-auto-routing-pool-users-dry-run',
    'dry-run',
    'read',
    JSON.stringify(['--cutover-at', '2099-01-01T00:00:00.000Z'])
  );
  for (const payload of [
    { ...basePayload, sent: SECRET },
    { ...basePayload, remaining: -1 },
    { ...basePayload, failed: 1.5 },
    { ...basePayload, cutoverAt: '2099-01-01T00:00:01Z' },
  ]) {
    const result = runCli(notifyArgs, {
      env: { ...leaseEnv('read'), STUB_STDOUT: `${JSON.stringify(payload)}\n` },
    });
    assert.equal(result.status, 1);
    assert.equal(result.summary.parseStatus, 'unparsed');
    assert.equal(result.summary.result, null);
    assert.ok(!JSON.stringify(result.summary).includes(SECRET));
    assert.deepEqual(result.leftoverState, []);
  }
});

test('refusals after the lease write only a fixed code and no operator string', () => {
  const injected = '::error::injected';
  const bracket = '##[error]injected';
  const reasonArgs = args('check-production-db-startup', 'dry-run', 'read');
  reasonArgs[reasonArgs.indexOf('--reason') + 1] = `why ${injected} ${bracket}`;
  const result = runCli(reasonArgs, {
    env: {
      ...leaseEnv('read'),
      DB_LEASE_EXPIRES_AT: new Date(Date.now() + 30_000).toISOString(),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refused \(lease_too_close_to_expiry\)/);
  const combined = result.stderr + JSON.stringify(result.summary) + result.stepSummary;
  assert.ok(!combined.includes(injected), combined);
  assert.ok(!combined.includes(bracket), combined);
  assert.equal(result.summary.reason, undefined);

  const badArgs = runCli(
    args(
      'check-production-db-startup',
      'dry-run',
      'read',
      JSON.stringify([`--x=${injected}${bracket}`])
    ),
    leaseEnv('read')
  );
  assert.equal(badArgs.status, 1);
  assert.match(badArgs.stderr, /refused \(invalid_flag\)/);
  assert.ok(!badArgs.stderr.includes(injected));
  assert.ok(!badArgs.stderr.includes(bracket));
  assert.equal(badArgs.argv, '');
});

test('revoke reports only the parsed counts for dry-run and apply', () => {
  const dry = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'dry-run',
      'read',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z'])
    ),
    {
      env: {
        ...leaseEnv('read'),
        STUB_STDOUT: [
          'Mode: dry run',
          'Created before: 2026-01-01T00:00:00.000Z',
          'Live device sessions to revoke: 7 (app: 5, device-auth: 2)',
          'Dry run: nothing revoked. Rerun with --execute to revoke.',
          SECRET,
        ].join('\n'),
      },
    }
  );
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.summary.result, {
    mode: 'dry-run',
    createdBefore: '2026-01-01T00:00:00.000Z',
    liveSessionsBefore: 7,
    appSessionsBefore: 5,
    deviceAuthSessionsBefore: 2,
    revokedTotal: null,
    batches: null,
    liveSessionsRemaining: null,
    totalSecretRotationRevoked: null,
    unconfirmedRealtimeClosures: null,
    realtimeClosesEnqueued: null,
    realtimeClosesPending: null,
    realtimeClosesSending: null,
    realtimeClosesFailed: null,
  });
  assert.ok(!JSON.stringify(dry.summary).includes(SECRET));

  const apply = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'apply',
      'write',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z'])
    ),
    {
      env: {
        ...leaseEnv('write'),
        STUB_STDOUT: [
          'Mode: execute',
          'Created before: 2026-01-01T00:00:00.000Z',
          'Live device sessions to revoke: 7 (app: 5, device-auth: 2)',
          'Batch 1: revoked 7 (total 7)',
          'Revoked: 7 in 1 batches',
          'Realtime closes enqueued: 14',
          'Realtime closes pending: 12, sending: 1, failed: 1',
          'Unconfirmed realtime device-session closes: session-ingest 0, event-service 0',
          'Live device sessions remaining before cutoff: 0',
          'Sessions with reason secret_rotation: 7',
        ].join('\n'),
      },
    }
  );
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(apply.summary.result.revokedTotal, 7);
  assert.equal(apply.summary.result.liveSessionsRemaining, 0);
  assert.equal(apply.summary.result.totalSecretRotationRevoked, 7);
  assert.deepEqual(apply.summary.result.unconfirmedRealtimeClosures, {
    sessionIngest: 0,
    eventService: 0,
  });
  assert.equal(apply.summary.result.realtimeClosesEnqueued, 14);
  assert.equal(apply.summary.result.realtimeClosesPending, 12);
  assert.equal(apply.summary.result.realtimeClosesSending, 1);
  assert.equal(apply.summary.result.realtimeClosesFailed, 1);
  assert.match(apply.argv, /--execute --yes/);
  // Apply forces the realtime-close gate even though the operator did not
  // pass it, exactly once.
  assert.equal(apply.argv.split('--require-realtime-close').length - 1, 1);

  assert.deepEqual(
    buildCommand('revoke-device-sessions-for-secret-rotation', 'apply', [
      '--created-before=2026-01-01T00:00:00Z',
      '--retry-realtime-closes',
      '--require-realtime-close',
    ]),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/d2026-11-25_revoke-device-sessions-for-secret-rotation.ts',
      '--created-before=2026-01-01T00:00:00Z',
      '--retry-realtime-closes',
      '--require-realtime-close',
      '--execute',
      '--yes',
    ]
  );
});

test('revoke with --require-realtime-close exits 1 but still parses unconfirmed closures', () => {
  const result = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'apply',
      'write',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z', '--require-realtime-close'])
    ),
    {
      env: {
        ...leaseEnv('write'),
        STUB_EXIT: '1',
        STUB_STDERR: `Realtime closes missing or failed for secret-rotation sessions; rerun with --retry-realtime-closes --require-realtime-close.\nFatal: ${SECRET}\n`,
        STUB_STDOUT: [
          'Mode: execute',
          'Created before: 2026-01-01T00:00:00.000Z',
          'Live device sessions to revoke: 7 (app: 5, device-auth: 2)',
          'Batch 1: revoked 7 (total 7)',
          'Revoked: 7 in 1 batches',
          'Enqueued realtime closes for 9 secret-rotation-revoked device sessions in 1 batches',
          'Realtime closes pending: 4, sending: 0, failed: 2',
          'Realtime closes enqueued: 12',
          'Unconfirmed realtime device-session closes: session-ingest 0, event-service 0',
          'Live device sessions remaining before cutoff: 0',
          'Sessions with reason secret_rotation: 9',
        ].join('\n'),
      },
    }
  );
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.summary.exitCode, 1);
  assert.equal(result.summary.parseStatus, 'parsed');
  assert.equal(result.summary.result.revokedTotal, 7);
  assert.equal(result.summary.result.totalSecretRotationRevoked, 9);
  assert.deepEqual(result.summary.result.unconfirmedRealtimeClosures, {
    sessionIngest: 0,
    eventService: 0,
  });
  assert.equal(result.summary.result.realtimeClosesEnqueued, 12);
  assert.equal(result.summary.result.realtimeClosesPending, 4);
  assert.equal(result.summary.result.realtimeClosesFailed, 2);
  assert.match(result.argv, /--require-realtime-close/);
  assert.ok(!JSON.stringify(result.summary).includes(SECRET));
});

test('revoke apply without realtime counters fails the parse instead of reporting nulls', () => {
  const result = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'apply',
      'write',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z'])
    ),
    {
      env: {
        ...leaseEnv('write'),
        STUB_STDOUT: [
          'Mode: execute',
          'Created before: 2026-01-01T00:00:00.000Z',
          'Live device sessions to revoke: 7 (app: 5, device-auth: 2)',
          'Revoked: 7 in 1 batches',
          SECRET,
        ].join('\n'),
      },
    }
  );
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.summary.parseStatus, 'unparsed');
  assert.equal(result.summary.result, null);
  assert.ok(!JSON.stringify(result.summary).includes(SECRET));
});

test('backfill reports a parsed count', () => {
  const result = runCli(args('backfill-free-trial-end-at', 'apply', 'write'), {
    env: {
      ...leaseEnv('write'),
      STUB_STDOUT: '✓ Backfilled free_trial_end_at for 12 organizations\n',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.result, {
    alreadyComplete: false,
    backfilledOrganizations: 12,
  });
});

test('cleanup-stale-membership-removals validates cutoff and parses dry-run and apply counts', () => {
  assert.throws(
    () =>
      buildCommand('cleanup-stale-membership-removals', 'dry-run', [
        '--removed-before=2099-01-01T00:00:00Z',
      ]),
    err => err instanceof OperatorArgumentError && err.code === 'removed_before_not_past'
  );
  assert.throws(
    () =>
      buildCommand('cleanup-stale-membership-removals', 'apply', [
        '--removed-before=2026-12-01T00:00:00Z',
        '--execute',
      ]),
    err => err instanceof OperatorArgumentError && err.code === 'runner_adds_execute'
  );

  const dryRun = runCli(
    args(
      'cleanup-stale-membership-removals',
      'dry-run',
      'read',
      JSON.stringify(['--removed-before=2026-12-01T00:00:00Z'])
    ),
    {
      env: {
        ...leaseEnv('read'),
        STUB_STDOUT: [
          'Database host: db.example.test',
          'Removed before: 2026-12-01T00:00:00.000Z',
          'Mode: dry run',
          'Stale removal tombstones before: 46 (organizations: 29)',
        ].join('\n'),
      },
    }
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.doesNotMatch(dryRun.argv, /--execute/);
  assert.deepEqual(dryRun.summary.result, {
    mode: 'dry-run',
    removedBefore: '2026-12-01T00:00:00.000Z',
    staleRemovalsBefore: 46,
    affectedOrganizationsBefore: 29,
    deletedTotal: null,
    staleRemovalsRemaining: null,
  });

  const apply = runCli(
    args(
      'cleanup-stale-membership-removals',
      'apply',
      'write',
      JSON.stringify(['--removed-before=2026-12-01T00:00:00Z'])
    ),
    {
      env: {
        ...leaseEnv('write'),
        STUB_STDOUT: [
          'Database host: db.example.test',
          'Removed before: 2026-12-01T00:00:00.000Z',
          'Mode: execute',
          'Stale removal tombstones before: 46 (organizations: 29)',
          'Deleted: 46',
          'Stale removal tombstones remaining before cutoff: 0',
        ].join('\n'),
      },
    }
  );
  assert.equal(apply.status, 0, apply.stderr);
  assert.match(apply.argv, /--execute --yes/);
  assert.deepEqual(apply.summary.result, {
    mode: 'apply',
    removedBefore: '2026-12-01T00:00:00.000Z',
    staleRemovalsBefore: 46,
    affectedOrganizationsBefore: 29,
    deletedTotal: 46,
    staleRemovalsRemaining: 0,
  });
});

test('bind-directory-root-organization validates ids and parses dry-run and apply state', () => {
  const ids = [
    '--organization-id=0b6c1f43-2d9e-4b7a-9f1e-5a3c2d1e0f9a',
    '--directory-id=directory_01KTPAFJ8MGCYJ0NET1JE35A4Z',
    '--workos-organization-id=org_01KTKYYTSMTJFSF4GFPK6A0JKC',
  ];
  for (const [replaced, code] of [
    ['--organization-id=not-a-uuid', 'invalid_organization_id'],
    ['--directory-id=directory_group_01MA1FTS9T86629QS07F5PRN43', 'invalid_directory_id'],
    ['--workos-organization-id=org_01KTKYYTSMTJFSF4GFPK6A0JKC;', 'invalid_workos_organization_id'],
  ]) {
    const prefix = replaced.slice(0, replaced.indexOf('='));
    assert.throws(
      () =>
        buildCommand(
          'bind-directory-root-organization',
          'dry-run',
          ids.map(arg => (arg.startsWith(`${prefix}=`) ? replaced : arg))
        ),
      err => err instanceof OperatorArgumentError && err.code === code
    );
  }
  assert.throws(
    () => buildCommand('bind-directory-root-organization', 'dry-run', ids.slice(1)),
    err => err instanceof OperatorArgumentError && err.code === 'missing_required_flag'
  );
  assert.throws(
    () => buildCommand('bind-directory-root-organization', 'apply', [...ids, '--execute']),
    err => err instanceof OperatorArgumentError && err.code === 'runner_adds_execute'
  );

  const dryRun = runCli(
    args('bind-directory-root-organization', 'dry-run', 'read', JSON.stringify(ids)),
    {
      env: {
        ...leaseEnv('read'),
        STUB_STDOUT: [
          'Database host: db.example.test',
          'Mode: dry run',
          'Target root eligible: yes',
          'Target root already bound: no',
          'Other organizations bound to directory: 0',
        ].join('\n'),
      },
    }
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.doesNotMatch(dryRun.argv, /--execute/);
  assert.deepEqual(dryRun.summary.result, {
    mode: 'dry-run',
    targetRootEligible: true,
    targetRootAlreadyBound: false,
    otherBoundOrganizations: 0,
    updated: null,
  });

  const apply = runCli(
    args('bind-directory-root-organization', 'apply', 'write', JSON.stringify(ids)),
    {
      env: {
        ...leaseEnv('write'),
        STUB_STDOUT: [
          'Database host: db.example.test',
          'Mode: execute',
          'Target root eligible: yes',
          'Target root already bound: no',
          'Other organizations bound to directory: 0',
          'Updated: 1',
        ].join('\n'),
      },
    }
  );
  assert.equal(apply.status, 0, apply.stderr);
  assert.match(apply.argv, /--execute --yes/);
  assert.deepEqual(apply.summary.result, {
    mode: 'apply',
    targetRootEligible: true,
    targetRootAlreadyBound: false,
    otherBoundOrganizations: 0,
    updated: 1,
  });
});

test('a failing child or an unparsed success records only a fixed classification', () => {
  const failing = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: {
      ...leaseEnv('read'),
      STUB_STDOUT: 'Production database startup smoke check passed.\n',
      STUB_STDERR: `Fatal: ${SECRET}\n::error::injected\n##[error]injected\n`,
      STUB_EXIT: '1',
    },
  });
  assert.equal(failing.status, 1);
  assert.equal(failing.summary.parseStatus, 'unparsed');
  assert.equal(failing.summary.result, null);
  assert.equal(failing.summary.exitCode, 1);
  assert.ok(!JSON.stringify(failing.summary).includes(SECRET));
  assert.ok(!failing.stepSummary.includes(SECRET));
  assert.ok(!failing.stderr.includes(SECRET));
  assert.ok(!failing.stderr.includes('::error::'));

  const unparsed = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    env: { ...leaseEnv('read'), STUB_STDOUT: 'something else\n' },
  });
  assert.equal(unparsed.status, 1);
  assert.equal(unparsed.summary.parseStatus, 'unparsed');
  assert.equal(unparsed.summary.result, null);
});

test('a failed summary write fails the run even when the child exits 0', () => {
  const result = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    summaryIsDirectory: true,
    env: {
      ...leaseEnv('read'),
      STUB_STDOUT: 'Production database startup smoke check passed.\n',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refused \(summary_write_failed\)/);
  assert.equal(result.summaryIsDirectory, true);
});

test('rejects out-of-range timeouts, TTLs, deadlines, and control characters', () => {
  const withValue = (flag, value) => {
    const list = args('check-production-db-startup', 'dry-run', 'read');
    list[list.indexOf(flag) + 1] = value;
    return list;
  };
  for (const [flag, value] of [
    ['--statement-timeout-ms', '4999'],
    ['--statement-timeout-ms', '1800001'],
    ['--lease-ttl-seconds', '299'],
    ['--lease-ttl-seconds', '1801'],
    ['--job-deadline-ms', '12'],
    ['--job-deadline-ms', '11111111111111111'],
    ['--reason', 'bad\nreason'],
  ]) {
    assert.equal(runCli(withValue(flag, value), leaseEnv('read')).status, 1, `${flag} ${value}`);
  }
  const control = runCli(
    args('check-production-db-startup', 'dry-run', 'read', JSON.stringify(['bad\u0000arg'])),
    leaseEnv('read')
  );
  assert.equal(control.status, 1);
});

test('unknown CLI flags fail before any child runs', () => {
  const result = runCli([...args('check-production-db-startup', 'dry-run', 'read'), '--send']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refused \(invalid_flag\)/);
  assert.equal(result.argv, '');
});

test('invalid inputs and near-expiry leases leave no notification state directory', () => {
  const notifyArgs = args(
    'notify-auto-routing-pool-users-dry-run',
    'dry-run',
    'read',
    JSON.stringify(['--cutover-at', '2099-01-01T00:00:00.000Z'])
  );
  const invalidArgs = [...notifyArgs];
  invalidArgs[invalidArgs.indexOf('--args-json') + 1] = JSON.stringify(['--cutover-at', 'nope']);
  const invalid = runCli(invalidArgs, leaseEnv('read'));
  assert.equal(invalid.status, 1);
  assert.deepEqual(invalid.leftoverState, []);

  const nearExpiry = runCli(notifyArgs, {
    env: { ...leaseEnv('read'), DB_LEASE_EXPIRES_AT: new Date(Date.now() + 200_000).toISOString() },
  });
  assert.equal(nearExpiry.status, 1);
  assert.deepEqual(nearExpiry.leftoverState, []);

  const nearJobDeadline = runCli(
    [...notifyArgs.slice(0, notifyArgs.indexOf('--job-deadline-ms') + 1), deadline(60_000)],
    leaseEnv('read')
  );
  assert.equal(nearJobDeadline.status, 1);
  assert.deepEqual(nearJobDeadline.leftoverState, []);
});

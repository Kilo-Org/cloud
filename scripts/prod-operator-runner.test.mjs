// Tests the four-script allowlist, strict argument grammar, lease correlation, structured
// counts-only parsing, and the absence of any raw child output in logs or artifacts.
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
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: process.env.HOME,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: stepSummary,
      STUB_ARGV_FILE: argvFile,
      ...overrides,
    };
    const result = spawnSync(process.execPath, [runner, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env,
    });
    const summaryPath = join(dir, 'operator-run-summary.json');
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf8')) : null,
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
    ...extra,
  ];
}

test('the workflow choices are the four registry ids, in order', () => {
  assert.deepEqual(SCRIPT_IDS, [
    'check-production-db-startup',
    'notify-auto-routing-pool-users-dry-run',
    'revoke-device-sessions-for-secret-rotation',
    'backfill-free-trial-end-at',
  ]);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.script_id.options, SCRIPT_IDS);
  assert.deepEqual(Object.keys(SCRIPTS), SCRIPT_IDS);
});

test('the workflow installs without OIDC and revokes before uploading the summary', () => {
  assert.deepEqual(workflow.permissions, {});
  assert.doesNotMatch(JSON.stringify(workflow), /\$\{\{\s*secrets\./);
  for (const [jobName, target] of [
    ['run-read-only', 'app-readonly'],
    ['run-write', 'app-dml'],
  ]) {
    const job = workflow.jobs[jobName];
    const install = job.steps.find(step => step.name === 'Install dependencies');
    assert.match(install.run, /--ignore-scripts/);
    assert.match(
      install.run,
      /env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u GITHUB_TOKEN/
    );
    assert.match(install.run, /read -ra install_args/);
    assert.doesNotMatch(install.run, /\$\{\{/);
    const lease = job.steps.find(step => step.id === 'db-lease');
    assert.equal(lease.with.target, target);
    const run = job.steps.find(step => step.name === 'Run operator script');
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
    const revokeIndex = job.steps.findIndex(step => step.name === 'Revoke DB operator lease');
    const uploadIndex = job.steps.findIndex(step => step.name === 'Upload operator run summary');
    assert.ok(revokeIndex !== -1 && uploadIndex !== -1 && revokeIndex < uploadIndex);
    assert.equal(job.steps[revokeIndex].with['fail-on-unconfirmed-revoke'], 'true');
    assert.equal(job.steps[uploadIndex].with['if-no-files-found'], 'warn');
  }
});

test('prints only the selected script workspace install filters', () => {
  const db = runCli(['--print-install-args', '--script-id', 'check-production-db-startup']);
  assert.equal(db.status, 0, db.stderr);
  assert.equal(db.stdout.trim(), 'args=--filter @kilocode/db... --filter kilocode-monorepo');
  const web = runCli(['--print-install-args', '--script-id', 'backfill-free-trial-end-at']);
  assert.equal(web.status, 0, web.stderr);
  assert.equal(web.stdout.trim(), 'args=--filter web... --filter kilocode-monorepo');
  assert.deepEqual(installFilters('check-production-db-startup'), [
    '--filter',
    '@kilocode/db...',
    '--filter',
    'kilocode-monorepo',
  ]);
});

test('enforces each script argument grammar', () => {
  const cases = [
    () => buildCommand('check-production-db-startup', 'dry-run', ['--send']),
    () => buildCommand('check-production-db-startup', 'dry-run', ['positional']),
    () => buildCommand('notify-auto-routing-pool-users-dry-run', 'dry-run', []),
    () =>
      buildCommand('notify-auto-routing-pool-users-dry-run', 'dry-run', [
        '--cutover-at',
        '2099-01-01T00:00:00Z',
        '--state-dir',
        '/tmp/x',
      ]),
    () =>
      buildCommand(
        'notify-auto-routing-pool-users-dry-run',
        'dry-run',
        ['--cutover-at', 'not-a-date'],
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
});

test('accepts the documented grammar and emits single-token flags', () => {
  assert.deepEqual(
    buildCommand(
      'notify-auto-routing-pool-users-dry-run',
      'dry-run',
      ['--cutover-at', '2099-01-01T00:00:00Z'],
      { stateDir: '/tmp/state' }
    ),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/notify-auto-routing-pool-users.ts',
      '--cutover-at',
      '2099-01-01T00:00:00Z',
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
      '--execute',
      '--yes',
    ]
  );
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
  assert.match(applyOnRead.stderr, /cannot run in lane/);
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
  assert.match(dryOnWrite.stderr, /cannot run in lane/);

  const target = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    DB_LEASE_TARGET: 'app-dml',
  });
  assert.equal(target.status, 1);
  assert.equal(target.summary?.status, 'refused');

  const prefix = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    DB_LEASE_ROLE_NAME: 'kilo_mig_123456789_ab12cd34ef56',
  });
  assert.equal(prefix.status, 1);

  const username = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    DATABASE_URL: RO_URL.replace(RO_ROLE, 'kilo_ro_999999999_ab12cd34ef56'),
  });
  assert.equal(username.status, 1);

  const expired = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    DB_LEASE_EXPIRES_AT: new Date(Date.now() + 20_000).toISOString(),
  });
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /less than 30s/);

  const bigTtl = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    DB_LEASE_TTL_SECONDS: '600',
  });
  assert.equal(bigTtl.status, 1);
});

test('check-production-db-startup reports a parsed pass and never replays child output', () => {
  const result = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    STUB_STDOUT: `Production database startup smoke check passed.\n${SECRET}\n`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.result, { checkPassed: true });
  assert.equal(result.summary.parseStatus, 'parsed');
  assert.equal(result.summary.lease.leaseId, LEASE_ID);
  assert.equal(result.summary.lease.effectiveTtlSeconds, 300);
  assert.equal(result.summary.lease.effectiveStatementTimeoutMs, 120000);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  const combined = JSON.stringify(result.summary) + result.stepSummary;
  assert.ok(!combined.includes(SECRET));
  assert.ok(!combined.includes('Production database startup smoke check passed'));
});

test('notify allocates a private state dir, parses allowlisted counts, and deletes the dir', () => {
  const payload = {
    mode: 'dry-run',
    cutoverAt: '2099-01-01T00:00:00Z',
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
      JSON.stringify(['--cutover-at', '2099-01-01T00:00:00Z'])
    ),
    { ...leaseEnv('read'), STUB_STDOUT: `${JSON.stringify(payload)}\n` }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.result, {
    mode: 'dry-run',
    cutoverAt: '2099-01-01T00:00:00Z',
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

test('revoke reports only the parsed counts for dry-run and apply', () => {
  const dry = runCli(
    args(
      'revoke-device-sessions-for-secret-rotation',
      'dry-run',
      'read',
      JSON.stringify(['--created-before=2026-01-01T00:00:00Z'])
    ),
    {
      ...leaseEnv('read'),
      STUB_STDOUT: [
        'Mode: dry run',
        'Created before: 2026-01-01T00:00:00.000Z',
        'Live device sessions to revoke: 7 (app: 5, device-auth: 2)',
        'Dry run: nothing revoked. Rerun with --execute to revoke.',
        SECRET,
      ].join('\n'),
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
      ...leaseEnv('write'),
      STUB_STDOUT: [
        'Mode: execute',
        'Created before: 2026-01-01T00:00:00.000Z',
        'Live device sessions to revoke: 7 (app: 5, device-auth: 2)',
        'Batch 1: revoked 7 (total 7)',
        'Revoked: 7 in 1 batches',
        'Live device sessions remaining before cutoff: 0',
        'Sessions with reason secret_rotation: 7',
      ].join('\n'),
    }
  );
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(apply.summary.result.revokedTotal, 7);
  assert.equal(apply.summary.result.liveSessionsRemaining, 0);
  assert.equal(apply.summary.result.totalSecretRotationRevoked, 7);
  assert.match(apply.argv, /--execute --yes/);
});

test('backfill reports a parsed count', () => {
  const result = runCli(args('backfill-free-trial-end-at', 'apply', 'write'), {
    ...leaseEnv('write'),
    STUB_STDOUT: '✓ Backfilled free_trial_end_at for 12 organizations\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.result, {
    alreadyComplete: false,
    backfilledOrganizations: 12,
  });
});

test('a failing child or an unparsed success records only a fixed classification', () => {
  const failing = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    STUB_STDOUT: 'Production database startup smoke check passed.\n',
    STUB_STDERR: `Fatal: ${SECRET}\n::error::injected\n`,
    STUB_EXIT: '1',
  });
  assert.equal(failing.status, 1);
  assert.equal(failing.summary.parseStatus, 'unparsed');
  assert.equal(failing.summary.result, null);
  assert.equal(failing.summary.exitCode, 1);
  assert.ok(!JSON.stringify(failing.summary).includes(SECRET));
  assert.ok(!failing.stepSummary.includes(SECRET));
  assert.ok(!failing.stderr.includes(SECRET));

  const unparsed = runCli(args('check-production-db-startup', 'dry-run', 'read'), {
    ...leaseEnv('read'),
    STUB_STDOUT: 'something else\n',
  });
  assert.equal(unparsed.status, 1);
  assert.equal(unparsed.summary.parseStatus, 'unparsed');
  assert.equal(unparsed.summary.result, null);
});

test('rejects out-of-range timeouts, TTLs, and control characters', () => {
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
  assert.match(result.stderr, /unknown flag --send/);
});

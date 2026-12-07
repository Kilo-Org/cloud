// Tests scripts/prod-operator/registry.mjs and run.mjs: the allowlist, strict argument grammar,
// mode/lane and lease guards, install-scope selection, and output redaction.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
const workflowPath = fileURLToPath(
  new URL('../.github/workflows/prod-operator-script.yml', import.meta.url)
);
const workflow = load(readFileSync(workflowPath, 'utf8'));

const LEASE_PASSWORD = 'lease-password-0123456789abcdef';
const TEST_BEARER = 'fakeBearer0123456789';
const RO_ROLE = 'kilo_ro_123456789_ab12cd34ef56';
const RO_URL = `postgresql://${RO_ROLE}:${LEASE_PASSWORD}@db.example.test:5432/postgres?sslmode=verify-full`;
const OP_ROLE = 'kilo_op_123456789_ab12cd34ef56';
const OP_URL = `postgresql://${OP_ROLE}:${LEASE_PASSWORD}@db.example.test:5432/postgres?sslmode=verify-full`;

const STUB_PNPM = `#!/usr/bin/env bash
printf 'NODE_ENV=%s POSTGRES_CONNECT_TIMEOUT=%s\\n' "$NODE_ENV" "$POSTGRES_CONNECT_TIMEOUT"
printf 'DATABASE_URL=%s GITHUB_TOKEN=%s OPERATOR_REASON=%s\\n' "\${DATABASE_URL-absent}" "\${GITHUB_TOKEN-absent}" "\${OPERATOR_REASON-absent}"
printf 'POSTGRES_URL=%s\\n' "$POSTGRES_URL"
printf 'Authorization: Bearer %s\\n' "$TEST_BEARER_TOKEN" >&2
exit 0
`;

function runCli(args, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prod-operator-test-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pnpm'), STUB_PNPM);
    chmodSync(join(bin, 'pnpm'), 0o755);
    const stepSummary = join(dir, 'step-summary.md');
    writeFileSync(stepSummary, '');
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: process.env.HOME,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: stepSummary,
      TEST_BEARER_TOKEN: TEST_BEARER,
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
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const baseRunArgs = (mode, lane) => [
  '--script-id',
  'check-production-db-startup',
  '--mode',
  mode,
  '--lane',
  lane,
  '--args-json',
  '[]',
  '--statement-timeout-ms',
  '120000',
  '--lease-ttl-seconds',
  '300',
  '--reason',
  'test run',
];

test('the workflow choices are the registry ids, in order', () => {
  const options = workflow.on.workflow_dispatch.inputs.script_id.options;
  assert.deepEqual(options, SCRIPT_IDS);
  assert.deepEqual(Object.keys(SCRIPTS), SCRIPT_IDS);
});

test('the workflow has two exclusive guarded jobs with a read and a write lease', () => {
  assert.deepEqual(workflow.permissions, {});
  assert.doesNotMatch(JSON.stringify(workflow), /\$\{\{\s*secrets\./);
  const read = workflow.jobs['run-read-only'];
  const write = workflow.jobs['run-write'];
  assert.equal(read.environment, 'production-operator-scripts-read');
  assert.equal(write.environment, 'production-operator-scripts-write');
  assert.match(read.if, /inputs\.mode == 'dry-run'/);
  assert.match(write.if, /inputs\.mode == 'apply'/);
  for (const [job, target] of [
    [read, 'app-readonly'],
    [write, 'app-dml'],
  ]) {
    assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
    const lease = job.steps.find(step => step.id === 'db-lease');
    assert.equal(lease.with.target, target);
    assert.equal(lease.with['sts-url'], 'https://sts.kiloapps.io');
    const revoke = job.steps.find(step => step.name === 'Revoke DB operator lease');
    assert.match(revoke.if, /always\(\)/);
    assert.match(revoke.if, /steps\.db-lease\.outputs\.LEASE_ID != ''/);
    const upload = job.steps.find(step => step.name === 'Upload operator run summary');
    assert.match(upload.if, /always\(\)/);
    assert.equal(upload.uses, 'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a');
    assert.equal(upload.with['if-no-files-found'], 'warn');
    const checkout = job.steps.find(step => step.uses?.startsWith('useblacksmith/checkout@'));
    assert.equal(checkout.uses, 'useblacksmith/checkout@41cdeedae8edb2e684ba22896a5fd2a3cb85db6b');
    assert.equal(checkout.env.BLACKSMITH_VM_ID, '');
  }
});

test('prints install filters for only the selected script workspaces', () => {
  const db = runCli(['--print-install-args', '--script-id', 'check-production-db-startup']);
  assert.equal(db.status, 0, db.stderr);
  assert.equal(db.stdout.trim(), 'args=--filter @kilocode/db... --filter kilocode-monorepo');
  assert.doesNotMatch(db.stdout, /--filter web/);

  const web = runCli(['--print-install-args', '--script-id', 'remove-discord-integration-row']);
  assert.equal(web.status, 0, web.stderr);
  assert.equal(web.stdout.trim(), 'args=--filter web... --filter kilocode-monorepo');
  assert.deepEqual(installFilters('check-production-db-startup'), [
    '--filter',
    '@kilocode/db...',
    '--filter',
    'kilocode-monorepo',
  ]);
});

test('rejects unknown flags, positionals, duplicate flags, and bad argument values', () => {
  const cases = [
    () => buildCommand('check-production-db-startup', 'dry-run', ['--send']),
    () => buildCommand('check-production-db-startup', 'dry-run', ['positional']),
    () => buildCommand('kiloclaw-org-trial-expiry-inventory', 'dry-run', ['--as-of', 'now']),
    () => buildCommand('kiloclaw-terminal-renewal-failure', 'dry-run', []),
    () => buildCommand('kiloclaw-terminal-renewal-failure', 'dry-run', ['list', '--limit', '0']),
    () =>
      buildCommand('kiloclaw-terminal-renewal-failure', 'dry-run', [
        'list',
        '--subscription-id',
        'a;b',
      ]),
    () => buildCommand('kiloclaw-subscription-alignment', 'apply', []),
    () => buildCommand('kiloclaw-subscription-alignment', 'apply', ['apply-duplicates', '--bulk']),
    () =>
      buildCommand('kiloclaw-subscription-alignment', 'dry-run', [
        'apply-duplicates',
        '--confirm-sandboxes-destroyed',
      ]),
    () => buildCommand('backfill-github-installations', 'dry-run', []),
    () => buildCommand('backfill-github-installations', 'apply', ['--reportRoles=true']),
    () => buildCommand('notify-auto-routing-pool-users-dry-run', 'dry-run', []),
    () =>
      buildCommand(
        'notify-auto-routing-pool-users-dry-run',
        'dry-run',
        ['--cutover-at', '2099-01-01T00:00:00Z', '--state-dir', '/etc'],
        { tempRoot: '/tmp/runner' }
      ),
    () =>
      buildCommand('remove-discord-integration-row', 'dry-run', ['--integration-id', 'not-a-uuid']),
    () => buildCommand('remove-discord-integration-row', 'apply', []),
    () => buildCommand('revoke-device-sessions-for-secret-rotation', 'apply', ['--execute']),
  ];
  for (const [index, run] of cases.entries()) {
    assert.throws(run, OperatorArgumentError, `case ${index}`);
  }
});

test('accepts the documented argument grammar', () => {
  assert.deepEqual(
    buildCommand('kiloclaw-terminal-renewal-failure', 'dry-run', [
      'list',
      '--subscription-id',
      'sub_123',
      '--limit',
      '25',
    ]),
    [
      'exec',
      'tsx',
      'scripts/kiloclaw-terminal-renewal-failure.ts',
      'list',
      '--subscription-id',
      'sub_123',
      '--limit',
      '25',
    ]
  );
  assert.deepEqual(
    buildCommand('remove-discord-integration-row', 'apply', [
      '--integration-id=11111111-2222-4333-8444-555555555555',
      '--execute',
    ]),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/d2026-11-22_remove-discord-integration-row.ts',
      '--integration-id=11111111-2222-4333-8444-555555555555',
      '--execute',
    ]
  );
  assert.deepEqual(
    buildCommand(
      'notify-auto-routing-pool-users-dry-run',
      'dry-run',
      ['--cutover-at', '2099-01-01T00:00:00Z', '--state-dir', '/tmp/runner/state'],
      { tempRoot: '/tmp/runner' }
    ),
    [
      '--filter',
      'web',
      'script',
      'src/scripts/notify-auto-routing-pool-users.ts',
      '--cutover-at',
      '2099-01-01T00:00:00Z',
      '--state-dir',
      '/tmp/runner/state',
    ]
  );
});

test('refuses a mode that cannot run in its lane, and a lane the script does not use', () => {
  const mismatch = runCli(baseRunArgs('apply', 'read'));
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /cannot run in lane/);

  const wrongLane = runCli(baseRunArgs('dry-run', 'write'));
  assert.equal(wrongLane.status, 1);
  assert.match(wrongLane.stderr, /cannot run in lane/);

  const unsupported = runCli([
    '--script-id',
    'backfill-free-trial-end-at',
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
  ]);
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /does not allow mode dry-run/);
});

test('refuses a lease target or role-name prefix that does not match the job lane', () => {
  const target = runCli(baseRunArgs('dry-run', 'read'), {
    DATABASE_URL: RO_URL,
    DB_LEASE_TARGET: 'app-dml',
    DB_LEASE_ROLE_NAME: RO_ROLE,
  });
  assert.equal(target.status, 1);
  assert.match(target.stderr, /DB_LEASE_TARGET/);
  assert.equal(target.summary?.status, 'refused');

  const prefix = runCli(baseRunArgs('dry-run', 'read'), {
    DATABASE_URL: RO_URL,
    DB_LEASE_TARGET: 'app-readonly',
    DB_LEASE_ROLE_NAME: 'kilo_mig_123456789_ab12cd34ef56',
  });
  assert.equal(prefix.status, 1);
  assert.match(prefix.stderr, /DB_LEASE_ROLE_NAME/);

  const username = runCli(baseRunArgs('dry-run', 'read'), {
    DATABASE_URL: RO_URL.replace(RO_ROLE, 'kilo_ro_999999999_ab12cd34ef56'),
    DB_LEASE_TARGET: 'app-readonly',
    DB_LEASE_ROLE_NAME: RO_ROLE,
  });
  assert.equal(username.status, 1);
  assert.match(username.stderr, /DATABASE_URL role/);
});

test('runs the child with production DB env, strips CI tokens, and redacts every secret', () => {
  const result = runCli(baseRunArgs('dry-run', 'read'), {
    DATABASE_URL: RO_URL,
    DB_LEASE_TARGET: 'app-readonly',
    DB_LEASE_ROLE_NAME: RO_ROLE,
    GITHUB_TOKEN: 'github-token-should-not-reach-child',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token-should-not-reach-child',
    OPERATOR_REASON: 'because',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.summary.status, 'ran');
  assert.equal(result.summary.exitCode, 0);
  assert.equal(result.summary.lane, 'read');
  assert.equal(result.summary.statementTimeoutMs, 120000);
  assert.equal(result.summary.leaseTtlSeconds, 300);
  assert.equal(result.summary.reason, 'test run');
  assert.deepEqual(result.summary.command.slice(0, 2), ['pnpm', 'exec']);

  const combined =
    JSON.stringify(result.summary) + result.stdout + result.stderr + result.stepSummary;
  for (const secret of [
    RO_URL,
    LEASE_PASSWORD,
    'github-token-should-not-reach-child',
    'oidc-request-token-should-not-reach-child',
    TEST_BEARER,
    'postgresql://',
  ]) {
    assert.ok(!combined.includes(secret), `leaked ${secret}`);
  }
  assert.match(result.summary.stdoutTail, /NODE_ENV=production/);
  assert.match(result.summary.stdoutTail, /POSTGRES_CONNECT_TIMEOUT=30000/);
  assert.match(result.summary.stdoutTail, /DATABASE_URL=absent/);
  assert.match(result.summary.stdoutTail, /GITHUB_TOKEN=absent/);
  assert.match(result.summary.stdoutTail, /OPERATOR_REASON=absent/);
  assert.match(result.summary.stderrTail, /\[redacted\]/);
  assert.match(result.stepSummary, /## Production operator script: check-production-db-startup/);
});

test('a write-lane run accepts only an app-dml lease', () => {
  const args = [
    '--script-id',
    'backfill-free-trial-end-at',
    '--mode',
    'apply',
    '--lane',
    'write',
    '--args-json',
    '[]',
    '--statement-timeout-ms',
    '120000',
    '--lease-ttl-seconds',
    '300',
    '--reason',
    'apply backfill',
  ];
  const ok = runCli(args, {
    DATABASE_URL: OP_URL,
    DB_LEASE_TARGET: 'app-dml',
    DB_LEASE_ROLE_NAME: OP_ROLE,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.summary.status, 'ran');
  assert.equal(ok.summary.lane, 'write');

  const readLease = runCli(args, {
    DATABASE_URL: RO_URL,
    DB_LEASE_TARGET: 'app-dml',
    DB_LEASE_ROLE_NAME: RO_ROLE,
  });
  assert.equal(readLease.status, 1);
  assert.match(readLease.stderr, /DB_LEASE_ROLE_NAME/);
});

test('rejects out-of-range statement timeouts, lease TTLs, and control characters in args', () => {
  const withValue = (flag, value) => {
    const args = baseRunArgs('dry-run', 'read');
    args[args.indexOf(flag) + 1] = value;
    return args;
  };
  for (const [flag, value] of [
    ['--statement-timeout-ms', '4999'],
    ['--statement-timeout-ms', '1800001'],
    ['--lease-ttl-seconds', '299'],
    ['--lease-ttl-seconds', '1801'],
    ['--reason', 'bad\nreason'],
  ]) {
    const result = runCli(withValue(flag, value), {
      DATABASE_URL: RO_URL,
      DB_LEASE_TARGET: 'app-readonly',
      DB_LEASE_ROLE_NAME: RO_ROLE,
    });
    assert.equal(result.status, 1, `${flag} ${value}`);
  }

  const control = runCli(
    [
      '--script-id',
      'check-production-db-startup',
      '--mode',
      'dry-run',
      '--lane',
      'read',
      '--args-json',
      '["bad\\u0000arg"]',
      '--statement-timeout-ms',
      '120000',
      '--lease-ttl-seconds',
      '300',
      '--reason',
      'test run',
    ],
    { DATABASE_URL: RO_URL, DB_LEASE_TARGET: 'app-readonly', DB_LEASE_ROLE_NAME: RO_ROLE }
  );
  assert.equal(control.status, 1);
  assert.match(control.stderr, /control character/);
});

test('unknown CLI flags fail before any child runs', () => {
  const result = runCli([...baseRunArgs('dry-run', 'read'), '--send']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown flag --send/);
});

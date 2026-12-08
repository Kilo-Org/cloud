// Tests the Step 14 (Q19) secret CRUD gates and the workflow that runs them. Each case builds a
// throwaway repository root, so the scan inputs are the fixture's policies, Wrangler configs, and
// scripts rather than this repository's live tree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  CHECKS,
  GateRefusal,
  MAX_READ_TTL_SECONDS,
  checkBreakGlassRead,
  checkCreate,
  checkDelete,
  loadPolicies,
  parsePolicy,
  redactForFeed,
  scanReferences,
  validateAttestation,
} from './sts-secret-crud-gate.mjs';

const gatePath = fileURLToPath(new URL('./sts-secret-crud-gate.mjs', import.meta.url));
const workflowPath = new URL('../../.github/workflows/prod-secret-crud.yml', import.meta.url);
const workflowText = readFileSync(workflowPath, 'utf8');
const workflow = load(workflowText);

const NOW = Date.parse('2026-12-08T12:00:00Z');
const REASON = 'rotate the watch token after a suspected leak';
// A fixture name: the delete gate scans scripts/, so a test that named a live secret would block
// that secret's real delete forever.
const NAME = 'EXAMPLE_CRUD_SECRET';
const FOLDER = '/ci/bouncer-watch';

const create = (repoRoot, overrides = {}) =>
  checkCreate({ repoRoot, secretName: NAME, folder: FOLDER, reason: REASON, ...overrides });

const read = (overrides = {}) =>
  checkBreakGlassRead({
    secretName: NAME,
    folder: FOLDER,
    reason: REASON,
    ttlSeconds: '600',
    postReadRotation: 'required',
    now: NOW,
    ...overrides,
  });

function policyBody(workload, secrets, kind = 'github-oidc') {
  const list = secrets.length === 0 ? ' []' : `\n${secrets.map(name => `  - ${name}`).join('\n')}`;
  return [
    '# fixture policy',
    `workload: ${workload}`,
    'identity:',
    `  kind: ${kind}`,
    '  repository: Kilo-Org/cloud',
    `secrets:${list}`,
    '',
  ].join('\n');
}

function fixture(t, { policies = {}, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sts-crud-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (Object.keys(policies).length > 0) {
    const directory = join(root, 'services/sts/policy');
    mkdirSync(directory, { recursive: true });
    for (const [name, body] of Object.entries(policies)) {
      writeFileSync(join(directory, name), body, 'utf8');
    }
  }
  for (const [path, body] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, body, 'utf8');
  }
  return root;
}

function refusal(code) {
  return error => error instanceof GateRefusal && error.code === code;
}

function attestation(overrides = {}) {
  return {
    windowStart: '2026-11-08T11:00:00Z',
    windowEnd: '2026-12-08T11:00:00Z',
    readCount: 0,
    ...overrides,
  };
}

function remove(repoRoot, overrides = {}) {
  return checkDelete({
    repoRoot,
    secretName: NAME,
    reason: REASON,
    attestation: attestation(),
    now: NOW,
    ...overrides,
  });
}

function runCli(args) {
  return spawnSync(process.execPath, [gatePath, ...args], { encoding: 'utf8' });
}

test('the policy reader takes the workload, identity kind and top-level secrets only', () => {
  const policy = parsePolicy(
    [
      'workload: ci-deploy-cloud',
      'identity:',
      '  kind: github-oidc',
      '  secrets: ignored',
      'secrets:',
      '  - ONE_KEY',
      "  - 'TWO_KEY'",
      'dynamic:',
      '  - grant: x',
      '    secrets: [NESTED_KEY]',
      '',
    ].join('\n')
  );
  assert.deepEqual(policy, {
    workload: 'ci-deploy-cloud',
    identityKind: 'github-oidc',
    secrets: ['ONE_KEY', 'TWO_KEY'],
  });
  assert.deepEqual(parsePolicy('workload: w\nsecrets: []\n').secrets, []);
});

test('create refuses an empty policy tree: no reviewed declaration, no write', t => {
  const root = fixture(t);
  assert.throws(() => create(root), refusal('secret_not_declared'));
});

test('create passes only for a declared name in the declaring policy folder', t => {
  const root = fixture(t, {
    policies: { 'bouncer-watch.yaml': policyBody('bouncer-watch', [NAME]) },
  });
  assert.deepEqual(create(root), {
    ok: true,
    check: 'check-create',
    secretName: NAME,
    folder: FOLDER,
    declaredIn: ['bouncer-watch'],
    duplicateAcrossPolicies: false,
    reasonRedacted: redactForFeed(REASON),
  });
});

test('create refuses a workload-identity folder for a GitHub policy and the reverse', t => {
  const root = fixture(t, {
    policies: { 'bouncer-watch.yaml': policyBody('bouncer-watch', [NAME]) },
  });
  assert.throws(
    () => create(root, { folder: '/workloads/bouncer-watch' }),
    refusal('folder_not_declared')
  );
  const worker = fixture(t, {
    policies: { 'kilo-chat.yaml': policyBody('kilo-chat', [NAME], 'cloudflare-oidc') },
  });
  assert.equal(create(worker, { folder: '/workloads/kilo-chat' }).folder, '/workloads/kilo-chat');
});

test('create refuses the minting folder before it reads any policy', t => {
  const root = fixture(t);
  for (const folder of ['/ci/minting', '/ci/minting/child']) {
    assert.throws(
      () => create(root, { secretName: 'ANY_KEY', folder }),
      refusal('minting_folder_forbidden'),
      folder
    );
  }
});

test('create refuses an invalid key, an invalid folder, and a missing reason', t => {
  const root = fixture(t);
  for (const secretName of ['lower_case', '1LEADING_DIGIT', 'HAS-DASH', 'X', '']) {
    assert.throws(
      () => create(root, { secretName }),
      refusal('invalid_secret_name'),
      String(secretName)
    );
  }
  for (const folder of ['', '/shared', '/ci/', '/ci/Upper', '/other/x']) {
    assert.throws(() => create(root, { folder }), refusal('invalid_folder'), folder);
  }
  for (const reason of ['', '   ', 'short']) {
    assert.throws(() => create(root, { reason }), refusal('reason_required'), reason);
  }
});

test('create refuses one policy that declares the same key twice', t => {
  const root = fixture(t, {
    policies: { 'dup.yaml': policyBody('dup', [NAME, NAME]) },
  });
  assert.throws(() => create(root, { folder: '/ci/dup' }), refusal('duplicate_secret_declaration'));
});

test('create reports a cross-policy declaration without refusing it', t => {
  const root = fixture(t, {
    policies: {
      'a.yaml': policyBody('a', [NAME]),
      'b.yaml': policyBody('b', [NAME]),
    },
  });
  const result = create(root, { folder: '/ci/a' });
  assert.equal(result.duplicateAcrossPolicies, true);
  assert.deepEqual(result.declaredIn, ['a', 'b']);
});

test('delete passes with zero references and a fresh zero-read attestation', t => {
  const root = fixture(t, {
    policies: { 'bouncer-watch.yaml': policyBody('bouncer-watch', ['OTHER_KEY']) },
    files: { 'services/bouncer-watch/wrangler.jsonc': '{ "vars": { "OTHER_KEY": "x" } }\n' },
  });
  assert.deepEqual(remove(root), {
    ok: true,
    check: 'check-delete',
    secretName: NAME,
    filesScanned: 2,
    references: 0,
    attestation: {
      windowStart: '2026-11-08T11:00:00.000Z',
      windowEnd: '2026-12-08T11:00:00.000Z',
      readCount: 0,
    },
    reasonRedacted: redactForFeed(REASON),
  });
});

test('delete is blocked by one reference in a policy, a Wrangler config, or a script', t => {
  const cases = [
    { policies: { 'bouncer-watch.yaml': policyBody('bouncer-watch', [NAME]) } },
    { files: { 'services/bouncer-watch/wrangler.jsonc': `{ "vars": { "${NAME}": "x" } }\n` } },
    { files: { 'scripts/deploy.mjs': `const key = process.env.${NAME};\n` } },
    { files: { 'scripts/ci/inner/deep.sh': `echo "$${NAME}"\n` } },
  ];
  for (const shape of cases) {
    const root = fixture(t, {
      ...shape,
      files: { 'services/bouncer-watch/wrangler.jsonc': '{}\n', ...shape.files },
    });
    assert.throws(() => remove(root), refusal('secret_referenced'), JSON.stringify(shape));
  }
});

test('the delete scan matches a whole name only', t => {
  const root = fixture(t, {
    files: {
      'scripts/a.mjs': `const before = '${NAME}_SUFFIX';\nconst after = 'X${NAME}';\n`,
    },
  });
  assert.deepEqual(scanReferences({ repoRoot: root, secretName: NAME }), {
    filesScanned: 1,
    references: [],
  });
});

test('delete fails closed without an attestation, with reads, stale, or too short', t => {
  const root = fixture(t);
  assert.throws(() => remove(root, { attestation: undefined }), refusal('attestation_missing'));
  assert.throws(
    () => remove(root, { attestation: attestation({ readCount: 3 }) }),
    refusal('axiom_reads_present')
  );
  assert.throws(
    () => remove(root, { attestation: attestation({ windowEnd: '2026-12-06T00:00:00Z' }) }),
    refusal('attestation_expired')
  );
  assert.throws(
    () => remove(root, { attestation: attestation({ windowStart: '2026-12-04T11:00:00Z' }) }),
    refusal('attestation_window_too_short')
  );
  for (const broken of [
    null,
    [],
    {},
    attestation({ windowStart: '2026-02-30T11:00:00Z' }),
    attestation({ windowEnd: '2026-12-08T11:00:00' }),
    attestation({ readCount: -1 }),
    attestation({ readCount: 1.5 }),
  ]) {
    assert.throws(
      () => remove(root, { attestation: broken }),
      refusal('attestation_invalid'),
      JSON.stringify(broken)
    );
  }
});

test('an attestation window older than a day is stale even when the lookback is covered', () => {
  assert.throws(
    () => validateAttestation(attestation({ windowEnd: '2026-12-07T11:00:00Z' }), { now: NOW }),
    refusal('attestation_expired')
  );
  assert.deepEqual(validateAttestation(attestation(), { now: NOW }).readCount, 0);
  assert.throws(
    () => validateAttestation(attestation(), { now: NOW, lookbackHours: 0 }),
    refusal('invalid_lookback')
  );
});

test('break-glass read emits the redacted feed payload at one hour', () => {
  assert.deepEqual(read(), {
    ok: true,
    check: 'check-break-glass-read',
    event: 'sts.break_glass.secret_read.requested',
    channel: '#kilo-admin-actions-feed',
    secretName: NAME,
    folder: FOLDER,
    ttlSeconds: 600,
    clamped: false,
    expiresAt: '2026-12-08T12:10:00.000Z',
    postReadRotation: 'required',
    reasonRedacted: redactForFeed(REASON),
  });
});

test('break-glass read clamps an over-cap TTL and refuses an expired one', () => {
  const clamped = read({ ttlSeconds: '7200' });
  assert.equal(clamped.ttlSeconds, MAX_READ_TTL_SECONDS);
  assert.equal(clamped.clamped, true);
  for (const ttlSeconds of ['0', '59', '-1', 'abc', '', 3600.5, undefined]) {
    assert.throws(() => read({ ttlSeconds }), refusal('invalid_ttl'), String(ttlSeconds));
  }
});

test('break-glass read requires the rotation flag, a reason, and a non-minting target', () => {
  for (const postReadRotation of ['optional', undefined, 'yes', true]) {
    assert.throws(
      () => read({ postReadRotation }),
      refusal('rotation_not_confirmed'),
      String(postReadRotation)
    );
  }
  assert.throws(() => read({ reason: '' }), refusal('reason_required'));
  assert.throws(() => read({ folder: '/ci/minting' }), refusal('minting_folder_forbidden'));
});

test('the feed payload masks addresses, identifiers, tokens, and markup', () => {
  const redacted = redactForFeed(
    'rotate for anton@example.com on 11111111-2222-4333-8444-555555555555 with ' +
      'postgresql://user:pass@db.example.test:5432/postgres and ghp_abcdefghijklmnopqrstuvwxyz012345 ' +
      'and `markup`'
  );
  for (const fragment of [
    'anton@example.com',
    '11111111-2222-4333',
    'postgresql://',
    'ghp_',
    '`',
  ]) {
    assert.equal(redacted.includes(fragment), false, fragment);
  }
  assert.match(redacted, /\[redacted-email\]/);
  assert.match(redacted, /\[redacted-id\]/);
  assert.match(redacted, /\[redacted-url\]/);
  assert.match(redacted, /\[redacted-token\]/);
  assert.throws(() => redactForFeed('x'.repeat(1001)), refusal('reason_too_long'));
});

test('the CLI prints one JSON document and never repeats an operator value on refusal', t => {
  const root = fixture(t, {
    policies: { 'bouncer-watch.yaml': policyBody('bouncer-watch', [NAME]) },
  });
  const secret = 'github_pat_abcdefghijklmnopqrstuvwxyz';
  const ok = runCli([
    'check-create',
    '--repo-root',
    root,
    '--secret-name',
    NAME,
    '--folder',
    FOLDER,
    '--reason',
    REASON,
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);
  assert.equal(ok.stderr, '');

  const denied = runCli([
    'check-break-glass-read',
    '--secret-name',
    NAME,
    '--folder',
    '/ci/minting',
    '--reason',
    `leaked ${secret} for anton@example.com`,
    '--ttl-seconds',
    '600',
    '--post-read-rotation',
    'required',
  ]);
  assert.equal(denied.status, 1);
  assert.deepEqual(JSON.parse(denied.stdout), {
    ok: false,
    check: 'check-break-glass-read',
    code: 'minting_folder_forbidden',
  });
  assert.equal(denied.stderr, 'sts-secret-crud-gate: refused (minting_folder_forbidden)\n');
  assert.equal(`${denied.stdout}${denied.stderr}`.includes(secret), false);
  assert.equal(`${denied.stdout}${denied.stderr}`.includes('anton@example.com'), false);
});

test('the CLI accepts an attestation file and refuses a malformed argument list', t => {
  const root = fixture(t);
  const file = join(root, 'attestation.json');
  writeFileSync(file, JSON.stringify(attestation()), 'utf8');
  const ok = runCli([
    'check-delete',
    '--repo-root',
    root,
    '--secret-name',
    NAME,
    '--reason',
    REASON,
    '--attestation-file',
    file,
    '--now',
    '2026-12-08T12:00:00Z',
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).filesScanned, 0);

  for (const args of [
    ['check-create'],
    ['nope'],
    ['check-create', '--secret-name', NAME, '--unknown', 'x'],
    ['check-delete', '--repo-root', root, '--secret-name', NAME, '--reason', REASON],
  ]) {
    const denied = runCli(args);
    assert.equal(denied.status, 1, args.join(' '));
    assert.equal(JSON.parse(denied.stdout).ok, false);
  }
  assert.deepEqual(CHECKS, ['check-create', 'check-delete', 'check-break-glass-read']);
});

test('the fixture secret name collides with no reviewed policy declaration', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const declared = loadPolicies(repoRoot).filter(policy => policy.secrets.includes(NAME));
  assert.deepEqual(
    declared.map(policy => policy.file),
    []
  );
});

test('the workflow is dispatch-only on main in the two-person protected environment', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const job = workflow.jobs.gate;
  assert.match(job.if, /github\.repository == 'Kilo-Org\/cloud'/);
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(job.environment, 'production-secret-crud');
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(workflow.concurrency.group, 'prod-secret-crud');
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  const options = workflow.on.workflow_dispatch.inputs.operation.options;
  assert.deepEqual(options, ['create', 'update', 'delete', 'break-glass-read']);
});

test('the workflow pins every action, carries no secret, and runs the gate before its plan', () => {
  const uses = workflow.jobs.gate.steps.map(step => step.uses).filter(Boolean);
  assert.equal(uses.length, 3);
  for (const reference of uses) {
    assert.match(reference, /^[^@]+@[0-9a-f]{40}$/, reference);
  }
  assert.equal(workflowText.includes('secrets.'), false);
  const steps = workflow.jobs.gate.steps;
  const gate = steps.find(step => step.run?.includes('scripts/security/sts-secret-crud-gate.mjs'));
  assert.ok(gate);
  for (const check of CHECKS) assert.ok(gate.run.includes(check), check);
  assert.match(gate.run, /"\$\{args\[@\]\}"/);
  for (const step of steps) {
    assert.equal(step.run?.includes('${{') ?? false, false, step.name);
  }
  const plan = steps.findIndex(step => step.name === 'Print the approved operator plan');
  assert.ok(steps.indexOf(gate) < plan);
  const env = workflow.jobs.gate.env;
  const inputs = [
    'OPERATION',
    'SECRET_NAME',
    'FOLDER',
    'REASON',
    'TTL_SECONDS',
    'LOOKBACK_HOURS',
    'AXIOM_ATTESTATION_JSON',
  ];
  for (const name of inputs) {
    assert.match(env[name], new RegExp(`^\\$\\{\\{ inputs\\.${name.toLowerCase()} \\}\\}$`), name);
  }
});

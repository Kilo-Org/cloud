// Holds the one-shot environment-less copier (.github/workflows/copy-ci-secrets-oidc.yml) to its
// reviewed shape, its row table to the STS CI policies (scripts/copy-secrets-to-infisical-rows.mjs),
// and runs its whole script against a stand-in curl that plays GitHub's OIDC endpoint and
// Infisical: fail-closed checks, masking, the preflight that blocks on unreconciled existing
// targets, create-only, the names-only readback, the run summary and the revoke. Delete this file
// with the workflow.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  assertPoliciesMatchSnapshot,
  assertRowsMatchSnapshot,
  COPY_LIST,
  workflowRows,
} from './copy-secrets-to-infisical-rows.mjs';

const WORKFLOW = new URL('../.github/workflows/copy-ci-secrets-oidc.yml', import.meta.url);
const workflowText = readFileSync(WORKFLOW, 'utf8');
const workflow = load(workflowText);

const AUDIENCE = 'urn:kilo:cloud:copy-ci-secrets-oidc';
const GATE =
  "github.repository == 'Kilo-Org/cloud' && github.repository_id == '1145038391' && github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch'";
const IDENTITY_ENV = '${{ vars.CI_COPY_OIDC_IDENTITY_ID }}';
const RECONCILED_ENV = '${{ inputs.reconciled }}';

const job = workflow.jobs.copy;
const step = job.steps[0];
const run = step.run;

const SOURCES = [...new Set(COPY_LIST.map(row => row.split(' ')[0]))];
const TARGETS = COPY_LIST.map(row => row.split(' ').slice(1).join(' '));
const pathName = target => {
  const [, path, name] = target.split(' ');
  return `${path}:${name}`;
};

test('the row table is the reviewed copy list', () => {
  assert.deepEqual(workflowRows(step), COPY_LIST);
});

test('each row is a secret of its policy, in that policy folder and environment, and every policy secret has a row', () => {
  assertRowsMatchSnapshot();
});

test('the policy files present match the snapshot', () => {
  assertPoliciesMatchSnapshot();
});

test('runs only on a dispatch on main of this repository, in no environment', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['reconciled']);
  assert.equal(workflow.on.workflow_dispatch.inputs.reconciled.required, false);
  assert.equal(workflow.on.workflow_dispatch.inputs.reconciled.type, 'string');
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, {
    group: 'copy-ci-secrets-oidc',
    'cancel-in-progress': false,
  });
  assert.deepEqual(Object.keys(workflow.jobs), ['copy']);
  assert.equal(job.if, GATE);
  assert.equal(job.environment, undefined);
  assert.equal(job.needs, undefined);
  assert.deepEqual(job.permissions, { 'id-token': 'write', contents: 'read' });
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.ok(job['timeout-minutes'] <= 10);
  assert.equal(job.steps.length, 1, 'one step, no checkout and no action');
  assert.equal(step.uses, undefined);
  assert.equal(step.shell, 'bash --noprofile --norc -euo pipefail {0}');
  // Inputs and values reach the script through env only, never through an expression.
  assert.doesNotMatch(run, /\$\{\{/);
  assert.ok(run.includes(`readonly AUDIENCE=${AUDIENCE}\n`));
  assert.ok(run.includes('readonly ORIGIN=https://eu.infisical.com\n'));
});

test('no step uses the job token or the GitHub API', () => {
  assert.doesNotMatch(workflowText, /github\.token|secrets\.GITHUB_TOKEN/);
  const text = JSON.stringify(job.steps);
  assert.doesNotMatch(text, /GH_TOKEN|GITHUB_TOKEN|GITHUB_API_URL|api\.github\.com/);
});

test('the step binds the identity id variable, the reconciled input and only the copied secrets', () => {
  assert.deepEqual(Object.keys(step.env), [
    'IDENTITY_ID',
    'RECONCILED',
    ...SOURCES.map(s => `V_${s}`),
  ]);
  assert.equal(step.env.IDENTITY_ID, IDENTITY_ENV);
  assert.equal(step.env.RECONCILED, RECONCILED_ENV);
  const secrets = [...workflowText.matchAll(/secrets\.(\w+)/g)].map(match => match[1]);
  assert.deepEqual([...new Set(secrets)].sort(), [...SOURCES].sort());
  const vars = [...workflowText.matchAll(/vars\.(\w+)/g)].map(match => match[1]);
  assert.deepEqual(vars, ['CI_COPY_OIDC_IDENTITY_ID']);
});

test('the script creates only and reads back names only', () => {
  assert.match(run, /"\$ORIGIN\/api\/v4\/secrets\/\$name"\) \|\| resp=/);
  assert.doesNotMatch(run, /-X\s|--request|PATCH|DELETE|--retry|upload-artifact/);
  assert.match(run, /trap on_exit EXIT/);
  assert.match(run, /echo "COPY_VERIFY \$env \$path \$name match=true"/);
  assert.match(run, /viewSecretValue=false&expandSecretReferences=false&includeImports=false/);
  // Values reach jq through $ENV, never through --arg.
  assert.doesNotMatch(run, /--arg [a-z]+ "\$\{!var\}"|\$V_[A-Z]/);
  // Masking and the empty-source check come before the first request.
  const firstRequest = run.indexOf('jwt=$(curl ');
  assert.ok(firstRequest > 0);
  for (const marker of ['mask "$var"', 'fail "empty source secrets', 'reason=would_be_trimmed']) {
    const at = run.indexOf(marker);
    assert.ok(at > 0 && at < firstRequest, `${marker} precedes the first request`);
  }
  // The OIDC token is masked before the login sends it; the access token before it is used.
  const login = run.indexOf('login=$(printf');
  assert.ok(run.indexOf('mask jwt') > firstRequest && run.indexOf('mask jwt') < login);
  assert.ok(
    run.indexOf('mask token') > login &&
      run.indexOf('mask token') < run.indexOf('before_request() {')
  );
});

test('the header says to delete the workflow after its run', () => {
  assert.match(workflowText, /^# ONE-SHOT\. Delete this file/m);
});

// ---- the whole script against stand-ins ----

// A curl stand-in: GitHub's OIDC token endpoint and the Infisical endpoints the script calls.
// State and a request log (no values: only which source variable a submitted value equals) live
// in FAKE_STATE; state.store persists across runs that share a directory.
// state.createOutcome[target]: a status to refuse with, 'store_502' (stores, then answers 502),
// 'echo_differs' (stores, then echoes another value) or { readbackVersion } (creates normally, then
// reads back at that version). A store entry may set type and hidden for the describe answer.
const FAKE_CURL = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const stateFile = path.join(process.env.FAKE_STATE, 'state.json');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const args = process.argv.slice(2);
let url, out, format = '', config = '', data, fail = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-w') format = args[++i];
  else if (a === '-o') out = args[++i];
  else if (a === '-K') config = fs.readFileSync(args[++i], 'utf8');
  else if (a === '-H') i++;
  else if (a === '--data-binary') { i++; data = fs.readFileSync(0, 'utf8'); }
  else if (a === '--connect-timeout' || a === '--max-time' || a === '--proto') i++;
  else if (a === '--fail') fail = true;
  else if (a === '-sS') {}
  else if (/^https:\/\//.test(a)) url = new URL(a);
  else { process.stderr.write('fake curl: unexpected argument ' + a + '\n'); process.exit(2); }
}
const method = data === undefined ? 'GET' : 'POST';
const bearer = /Authorization: Bearer access-token/.test(config);
const entry = { method, host: url.host, path: url.pathname, query: Object.fromEntries(url.searchParams), bearer };
let status = 404, body = {};
const key = (env, p, name) => env + ' ' + p + ' ' + name;
const sourceOf = value => Object.keys(process.env).filter(k => k.startsWith('V_') && process.env[k] === value);
if (url.host === 'oidc.test') {
  status = /bearer request-token/.test(config) ? 200 : 401;
  body = { value: 'github-jwt' };
  entry.audience = url.searchParams.get('audience');
} else if (url.pathname === '/api/v1/auth/oidc-auth/login') {
  const req = JSON.parse(data);
  entry.identityId = req.identityId;
  entry.jwt = req.jwt === 'github-jwt';
  status = state.loginStatus ?? 200;
  body = status === 200 ? { accessToken: 'access-token', expiresIn: 300 } : { message: 'refused' };
} else if (url.pathname === '/api/v1/auth/token/revoke') {
  state.revoked = JSON.parse(data).accessToken === 'access-token';
  status = 200;
} else if (!bearer) {
  status = 401;
} else if (state.revoked) {
  status = 401;
  body = { message: 'Failed to authenticate identity: access token has been revoked' };
} else if (method === 'POST' && url.pathname.startsWith('/api/v4/secrets/')) {
  const name = url.pathname.slice('/api/v4/secrets/'.length);
  const req = JSON.parse(data);
  const k = key(req.environment, req.secretPath, name);
  const outcome = state.createOutcome?.[k];
  entry.target = k;
  entry.valueFrom = sourceOf(req.secretValue);
  entry.type = req.type;
  if (typeof outcome === 'number') {
    status = outcome;
    body = { message: 'denied' };
  } else if (state.store[k]) {
    status = 400;
    body = { message: "Secret '" + name + "' already exists in path '" + req.secretPath + "' of environment '" + req.environment + "'" };
  } else {
    state.store[k] = { version: outcome?.readbackVersion ?? 1 };
    status = outcome === 'store_502' ? 502 : 200;
    const echoed = outcome === 'echo_differs' ? req.secretValue + 'x' : req.secretValue;
    body = status === 200
      ? { secret: { secretKey: name, version: 1, environment: req.environment, type: 'shared', secretValue: echoed } }
      : { message: 'bad gateway' };
  }
} else if (method === 'GET' && url.pathname.startsWith('/api/v4/secrets/')) {
  const name = url.pathname.slice('/api/v4/secrets/'.length);
  const q = url.searchParams;
  const k = key(q.get('environment'), q.get('secretPath'), name);
  entry.target = k;
  const s = state.store[k];
  if (s) {
    status = 200;
    body = { secret: { secretKey: name, secretPath: q.get('secretPath'), environment: q.get('environment'), type: s.type ?? 'shared', version: s.version, secretValue: '<hidden-by-infisical>', secretValueHidden: s.hidden ?? true } };
  } else {
    body = { message: "Secret with name '" + name + "' not found" };
  }
} else if (method === 'GET' && url.pathname === '/api/v4/secrets') {
  status = 200;
  body = { secrets: [] };
}
entry.status = status;
state.requests.push(entry);
fs.writeFileSync(stateFile, JSON.stringify(state));
const text = JSON.stringify(body);
if (fail && status >= 400) process.exit(22);
if (out !== '/dev/null') process.stdout.write(text);
process.stdout.write(format.replace(/\\n/g, '\n').replace('%{http_code}', String(status)));
`;

const VALUES = Object.fromEntries(SOURCES.map(name => [`V_${name}`, `fake-${name}-value`]));
// A multi-line value with characters a workflow command escapes.
VALUES.V_DOC_WEBHOOK_URL = 'https://hook.example/fake%path\nsecond-line-of-fake\r\nthird';

// Runs the step script once. With `dir`, the stand-in's store persists across calls (the caller
// removes the directory); every call starts a fresh request log and an unrevoked token.
function runScript({
  values = VALUES,
  identityId = '0000000a-0000-4000-8000-000000000000',
  reconciled = '',
  existing = {},
  createOutcome = {},
  loginStatus,
  dir: kept,
} = {}) {
  const dir = kept ?? mkdtempSync(join(tmpdir(), 'copy-ci-oidc-'));
  try {
    writeFileSync(join(dir, 'curl'), FAKE_CURL);
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'curl'), 0o755);
    chmodSync(join(dir, 'sleep'), 0o755);
    const statePath = join(dir, 'state.json');
    const store = existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, 'utf8')).store
      : existing;
    writeFileSync(
      statePath,
      JSON.stringify({ store, createOutcome, loginStatus, revoked: false, requests: [] })
    );
    const summaryFile = join(dir, 'summary.md');
    writeFileSync(summaryFile, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', run], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_STATE: dir,
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_TRIGGERING_ACTOR: 'operator',
        GITHUB_STEP_SUMMARY: summaryFile,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.test/token?api-version=2.0',
        IDENTITY_ID: identityId,
        RECONCILED: reconciled,
        ...values,
      },
    });
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      ...result,
      state,
      summary: readFileSync(summaryFile, 'utf8'),
      output: `${result.stdout}${result.stderr}`,
    };
  } finally {
    if (!kept) rmSync(dir, { recursive: true, force: true });
  }
}

const isCreate = q => q.method === 'POST' && q.path.startsWith('/api/v4/secrets/');
const isDescribe = q => q.method === 'GET' && q.path.startsWith('/api/v4/secrets/');

// Every value line appears only inside its own ::add-mask:: command.
function assertNoValueOutsideMasks(text, values = VALUES) {
  const lines = text.split('\n').filter(line => !line.startsWith('::add-mask::'));
  for (const value of Object.values(values)) {
    for (const part of value.split(/\r?\n/).filter(Boolean)) {
      for (const line of lines)
        assert.ok(!line.includes(part), `a value line was printed: ${line}`);
    }
  }
}

function summaryRow(row, result, readback) {
  const [source, env, path, name] = row.split(' ');
  return `| ${env} | \`${path}\` | \`${name}\` | \`${source}\` | ${result} | ${readback} |`;
}

test('script: a fresh run checks, creates and verifies all 13, reads each back and revokes', () => {
  const r = runScript();
  assert.equal(r.status, 0, r.output);
  // Masks come first, one per value line, escaped for the workflow command.
  const masks = r.stdout.split('\n').filter(line => line.startsWith('::add-mask::'));
  assert.ok(r.stdout.startsWith('::add-mask::'), 'masking runs before anything is printed');
  assert.ok(masks.includes('::add-mask::https://hook.example/fake%25path'));
  assert.ok(masks.includes('::add-mask::second-line-of-fake'));
  assert.ok(masks.includes('::add-mask::third'));
  for (const name of SOURCES.filter(n => n !== 'DOC_WEBHOOK_URL')) {
    assert.ok(masks.includes(`::add-mask::fake-${name}-value`), name);
  }
  // Both tokens are masked as soon as they are obtained.
  const at = line => r.stdout.split('\n').indexOf(line);
  assert.ok(at('::add-mask::github-jwt') > 0);
  assert.ok(at('::add-mask::access-token') > at('::add-mask::github-jwt'));
  assert.ok(at('::add-mask::access-token') < at('Infisical login: HTTP 200, expiresIn=300'));
  assertNoValueOutsideMasks(r.output);
  assertNoValueOutsideMasks(r.summary);

  const reqs = r.state.requests;
  assert.equal(reqs[0].host, 'oidc.test');
  assert.equal(reqs[0].audience, AUDIENCE);
  assert.deepEqual(
    { identityId: reqs[1].identityId, jwt: reqs[1].jwt, path: reqs[1].path },
    {
      identityId: '0000000a-0000-4000-8000-000000000000',
      jwt: true,
      path: '/api/v1/auth/oidc-auth/login',
    }
  );
  // 13 preflight describes, 13 creates, 13 readback describes, in that order.
  const api = reqs.filter(q => isCreate(q) || isDescribe(q));
  assert.deepEqual(
    api.map(q => q.method),
    [...Array(13).fill('GET'), ...Array(13).fill('POST'), ...Array(13).fill('GET')]
  );
  assert.deepEqual(
    api.slice(0, 13).map(q => q.target),
    TARGETS
  );
  assert.deepEqual(
    api.slice(13, 26).map(q => q.target),
    TARGETS
  );
  assert.deepEqual(
    api.slice(26).map(q => q.target),
    TARGETS
  );
  for (const [i, q] of api.slice(13, 26).entries()) {
    const source = COPY_LIST[i].split(' ')[0];
    assert.ok(q.valueFrom.includes(`V_${source}`), `${q.target} sends ${source}`);
    assert.equal(q.type, 'shared');
  }
  for (const q of api.filter(isDescribe)) {
    assert.equal(q.query.viewSecretValue, 'false');
    assert.equal(q.query.includeImports, 'false');
    assert.equal(q.query.expandSecretReferences, 'false');
    assert.equal(q.query.type, 'shared');
  }
  assert.equal(reqs.at(-2).path, '/api/v1/auth/token/revoke');
  assert.equal(reqs.at(-1).status, 401);
  // 13 preflight + 13 creates + 13 readbacks + the check after the revoke: the uses limit.
  assert.equal(reqs.filter(q => q.bearer).length, 40);

  for (const target of TARGETS) {
    const [env, path, name] = target.split(' ');
    assert.match(r.stdout, new RegExp(`^preflight ${env} ${path} ${name} exists=false$`, 'm'));
    assert.match(r.stdout, new RegExp(`^COPY_VERIFY ${env} ${path} ${name} match=true$`, 'm'));
    assert.match(
      r.stdout,
      new RegExp(
        `^READBACK ${env} ${path} ${name} http=200 present=true version=1 version_ok=true value_hidden=true$`,
        'm'
      )
    );
  }
  assert.match(r.stdout, /^all 13 targets present at version 1: ok=13 exists_unverified=0 /m);
  assert.match(
    r.stdout,
    /^access token: revoke=HTTP 200, request after revoke=HTTP 401, revoked=true category=revoked$/m
  );
  for (const row of COPY_LIST) {
    assert.ok(r.summary.includes(summaryRow(row, 'ok', 'http=200 present=true version=1')), row);
  }
  assert.match(r.summary, /operator's `gh secret list` record/);
  assert.match(r.summary, /revoked=true/);
});

test('script: an existing target blocks a plain dispatch before any write', () => {
  const r = runScript({
    existing: { 'production /ci/ci-vercel-promote VERCEL_TOKEN': { version: 1 } },
  });
  assert.equal(r.status, 1);
  assert.match(
    r.stdout,
    /::error::targets exist that this run cannot verify: \/ci\/ci-vercel-promote:VERCEL_TOKEN; reconcile each in the console, then list it in input reconciled; nothing was written/
  );
  assert.equal(r.state.requests.filter(isCreate).length, 0);
  assert.match(r.stdout, /revoked=true/);
  assert.ok(r.summary.includes('| `VERCEL_TOKEN` | exists_unverified | not_checked |'));
});

test('script: a reconciled existing target is skipped and reported exists_unverified, never ok', () => {
  const r = runScript({
    existing: {
      'production /ci/ci-vercel-promote VERCEL_TOKEN': { version: 1 },
      'staging /ci/ci-kiloclaw-dev-push FLY_DEV_API_TOKEN': { version: 1 },
    },
    reconciled: '/ci/ci-vercel-promote:VERCEL_TOKEN,/ci/ci-kiloclaw-dev-push:FLY_DEV_API_TOKEN',
  });
  assert.equal(r.status, 0, r.output);
  assert.match(
    r.stdout,
    /^preflight production \/ci\/ci-vercel-promote VERCEL_TOKEN exists=true reconciled=true version=1 \(skipped, not written\)$/m
  );
  assert.deepEqual(
    r.state.requests
      .filter(isCreate)
      .map(q => q.target)
      .filter(t => /VERCEL_TOKEN$|FLY_DEV/.test(t)),
    []
  );
  assert.equal(r.state.requests.filter(isCreate).length, 11);
  assert.match(r.stdout, /^all 13 targets present at version 1: ok=11 exists_unverified=2 /m);
  const promote = COPY_LIST.find(row => row.startsWith('VERCEL_TOKEN production'));
  assert.ok(
    r.summary.includes(summaryRow(promote, 'exists_unverified', 'http=200 present=true version=1'))
  );
  assert.doesNotMatch(r.stdout, /COPY_VERIFY production \/ci\/ci-vercel-promote VERCEL_TOKEN/);
  assertNoValueOutsideMasks(r.output);
});

test('script: an ambiguous create blocks a plain re-dispatch until it is reconciled (persisted state)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copy-ci-oidc-runs-'));
  try {
    const third = TARGETS[2];
    // Run 1: the third create is stored but answered 502.
    const first = runScript({ dir, createOutcome: { [third]: 'store_502' } });
    assert.equal(first.status, 1);
    assert.match(
      first.stdout,
      /VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY created=unknown reason=http_502/
    );
    assert.ok(
      first.summary.includes('| `VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY` | unknown | not_checked |')
    );
    assert.equal(first.state.requests.filter(isCreate).length, 3);

    // Run 2, a plain re-dispatch: blocked at preflight, nothing written.
    const second = runScript({ dir });
    assert.equal(second.status, 1);
    assert.equal(second.state.requests.filter(isCreate).length, 0);
    assert.ok(
      second.stdout.includes(
        `targets exist that this run cannot verify: ${TARGETS.slice(0, 3).map(pathName).join(' ')}; reconcile each in the console`
      ),
      second.output
    );
    assert.equal((second.summary.match(/\| exists_unverified \|/g) ?? []).length, 3);
    assert.doesNotMatch(second.summary, /\| ok \|/);

    // Run 3, after reconciliation: the three are skipped as exists_unverified, the rest created.
    const third3 = runScript({ dir, reconciled: TARGETS.slice(0, 3).map(pathName).join(',') });
    assert.equal(third3.status, 0, third3.output);
    assert.deepEqual(
      third3.state.requests.filter(isCreate).map(q => q.target),
      TARGETS.slice(3)
    );
    assert.match(
      third3.stdout,
      /^all 13 targets present at version 1: ok=10 exists_unverified=3 /m
    );
    for (const row of COPY_LIST.slice(0, 3)) {
      assert.ok(
        third3.summary.includes(
          summaryRow(row, 'exists_unverified', 'http=200 present=true version=1')
        ),
        row
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('script: an unconfirmed create echo fails the run and blocks the next plain dispatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copy-ci-oidc-runs-'));
  try {
    const first = runScript({ dir, createOutcome: { [TARGETS[0]]: 'echo_differs' } });
    assert.equal(first.status, 1);
    assert.match(
      first.stdout,
      /COPY_VERIFY production \/ci\/ci-vercel-stage-production-app VERCEL_TOKEN_APP match=false echo=differs/
    );
    assert.ok(first.summary.includes('| `VERCEL_TOKEN_APP` | created_unconfirmed | not_checked |'));
    const second = runScript({ dir });
    assert.equal(second.status, 1);
    assert.equal(second.state.requests.filter(isCreate).length, 0);
    assert.match(
      second.stdout,
      /cannot verify: \/ci\/ci-vercel-stage-production-app:VERCEL_TOKEN_APP;/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('script: a reconciled target that is not at the number version 1 stops the run before any create', () => {
  for (const version of [3, -1, '1', 'v1']) {
    const target = 'production /ci/ci-auto-docs DOC_WEBHOOK_SECRET';
    const r = runScript({
      existing: { [target]: { version } },
      reconciled: '/ci/ci-auto-docs:DOC_WEBHOOK_SECRET',
    });
    const shown = JSON.stringify(version).replace(/[^0-9A-Za-z."-]/g, '');
    assert.equal(r.status, 1, `version ${JSON.stringify(version)}`);
    assert.ok(
      r.stdout.includes(
        `preflight ${target} exists=true reconciled=true version=${shown} version_ok=false value_hidden=true`
      ),
      r.output
    );
    assert.match(
      r.stdout,
      /::error::reconciled targets are not at version 1 \(a number\) with the value hidden: \/ci\/ci-auto-docs:DOC_WEBHOOK_SECRET; nothing was written/
    );
    assert.equal(r.state.requests.filter(isCreate).length, 0);
    // Only the 13 preflight describes ran; no readback.
    assert.equal(r.state.requests.filter(isDescribe).length, 13);
    assert.match(r.stdout, /revoked=true/);
  }
});

test('script: a reconciled target with a shown value or another type stops the run before any create', () => {
  const target = 'production /ci/ci-auto-docs DOC_WEBHOOK_SECRET';
  for (const [entry, message] of [
    [{ version: 1, hidden: false }, /reconciled=true version=1 version_ok=true value_hidden=false/],
    [
      { version: 1, type: 'personal' },
      /preflight: production \/ci\/ci-auto-docs DOC_WEBHOOK_SECRET answered HTTP 200 match=false; nothing was written/,
    ],
  ]) {
    const r = runScript({
      existing: { [target]: entry },
      reconciled: '/ci/ci-auto-docs:DOC_WEBHOOK_SECRET',
    });
    assert.equal(r.status, 1, JSON.stringify(entry));
    assert.match(r.stdout, message);
    assert.equal(r.state.requests.filter(isCreate).length, 0);
    assert.match(r.stdout, /revoked=true/);
  }
});

test('script: a readback version that is not the number 1 fails the run', () => {
  // The target passes preflight as absent, is created, then reads back at another version.
  const dir = mkdtempSync(join(tmpdir(), 'copy-ci-oidc-runs-'));
  try {
    for (const version of [2, '1']) {
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ store: {} }));
      const r = runScript({ dir, createOutcome: { [TARGETS[11]]: { readbackVersion: version } } });
      assert.equal(r.status, 1, `version ${JSON.stringify(version)}`);
      assert.match(
        r.stdout,
        new RegExp(
          `READBACK ${TARGETS[11]} http=200 present=true version=${JSON.stringify(version).replace(/[^0-9A-Za-z."-]/g, '')} version_ok=false`
        )
      );
      assert.match(r.stdout, /::error::readback: a target is not present at version 1/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('script: a malformed reconciled input stops the run before any request', () => {
  for (const [reconciled, message] of [
    [
      '/ci/ci-vercel-promote:NOT_A_TARGET',
      'reconciled: /ci/ci-vercel-promote:NOT_A_TARGET is not one of the 13 targets',
    ],
    [
      '/ci/ci-auto-docs:DOC_WEBHOOK_URL,/ci/ci-auto-docs:DOC_WEBHOOK_URL',
      'reconciled: /ci/ci-auto-docs:DOC_WEBHOOK_URL is listed twice',
    ],
    ['/ci/ci-auto-docs:DOC_WEBHOOK_URL;x', 'reconciled must be a comma list of <path>:<name>'],
  ]) {
    const r = runScript({ reconciled });
    assert.equal(r.status, 1, reconciled);
    assert.ok(r.stdout.includes(`::error::${message}`), r.output);
    assert.deepEqual(r.state.requests, []);
  }
});

test('script: an empty source stops the run before any request and names it', () => {
  const r = runScript({ values: { ...VALUES, V_EXPO_TOKEN: '', V_SENTRY_AUTH_TOKEN: '' } });
  assert.equal(r.status, 1);
  assert.match(
    r.stdout,
    /::error::empty source secrets \(unset, or not set at repository level\): SENTRY_AUTH_TOKEN EXPO_TOKEN; nothing was sent to Infisical/
  );
  assert.deepEqual(r.state.requests, []);
  // The summary still lists every target, none attempted.
  assert.equal((r.summary.match(/\| not_attempted \| not_checked \|/g) ?? []).length, 13);
});

test('script: a missing or malformed identity id stops the run before any request', () => {
  for (const [identityId, message] of [
    ['', 'repository variable CI_COPY_OIDC_IDENTITY_ID is missing or empty'],
    [
      '0000000A-0000-4000-8000-000000000000',
      'repository variable CI_COPY_OIDC_IDENTITY_ID is not a lowercase UUID',
    ],
  ]) {
    const r = runScript({ identityId });
    assert.equal(r.status, 1, identityId);
    assert.ok(r.stdout.includes(`::error::${message}`), r.output);
    assert.deepEqual(r.state.requests, []);
  }
});

test('script: a value Infisical would trim or expand is refused before any request', () => {
  for (const value of [' padded', 'has ${REF}']) {
    const r = runScript({ values: { ...VALUES, V_VERCEL_TOKEN: value } });
    assert.equal(r.status, 1, value);
    assert.match(
      r.stdout,
      /^check VERCEL_TOKEN value_ok=false reason=(would_be_trimmed|reference_syntax)$/m
    );
    assert.deepEqual(r.state.requests, []);
  }
});

test('script: a refused login writes nothing', () => {
  const r = runScript({ loginStatus: 403 });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error::Infisical OIDC login refused: HTTP 403; nothing was written/);
  assert.equal(r.state.requests.filter(q => q.path.startsWith('/api/v4/')).length, 0);
});

test('script: any other create failure stops the run, leaves the rest unattempted and revokes', () => {
  const r = runScript({ createOutcome: { [TARGETS[2]]: 403 } });
  assert.equal(r.status, 1);
  assert.equal(r.state.requests.filter(isCreate).length, 3);
  // Only the 13 preflight describes ran; no readback.
  assert.equal(r.state.requests.filter(isDescribe).length, 13);
  assert.match(r.stdout, /created=no reason=http_403/);
  assert.match(r.stdout, /revoked=true/);
  assert.ok(
    r.summary.includes('| `VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY` | failed | not_checked |')
  );
  assert.equal((r.summary.match(/\| not_attempted \| not_checked \|/g) ?? []).length, 10);
});

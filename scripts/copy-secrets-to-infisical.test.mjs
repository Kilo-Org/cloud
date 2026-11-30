// Holds the one-shot copy workflow (.github/workflows/copy-secrets-to-infisical.yml) to its
// reviewed shape and its row table to the STS CI policies that read the copied values
// (scripts/copy-secrets-to-infisical-rows.mjs holds the table, the policy snapshot and how to run
// the comparison against real policy files). Delete this file with the workflow.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  assertPoliciesMatchSnapshot,
  assertRowsMatchSnapshot,
  COPY_LIST,
  workflowRows,
} from './copy-secrets-to-infisical-rows.mjs';

const WORKFLOW = new URL('../.github/workflows/copy-secrets-to-infisical.yml', import.meta.url);

const workflowText = readFileSync(WORKFLOW, 'utf8');
const workflow = load(workflowText);

const AUDIENCE = 'urn:kilo:cloud:copy-secrets-to-infisical';
const GATE =
  "github.repository == 'Kilo-Org/cloud' && github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && github.triggering_actor == 'iscekic'";

const copyStep = workflow.jobs.copy.steps[0];
const probeStep = workflow.jobs['probe-login'].steps[0];

test('the row table is the reviewed copy list', () => {
  assert.deepEqual(workflowRows(copyStep), COPY_LIST);
});

test('each row is a secret of its policy, in that policy folder and environment, and every policy secret has a row', () => {
  assertRowsMatchSnapshot();
});

test('the policy files present match the snapshot', () => {
  assertPoliciesMatchSnapshot();
});

const COMMIT_CHECK =
  '[[ $EXPECTED_COMMIT =~ ^[0-9a-f]{40}$ && $EXPECTED_COMMIT == "$GITHUB_SHA" ]] ||\n' +
  '  fail "expected_commit is not the dispatched commit $GITHUB_SHA"\n';
const EXPECTED_COMMIT_ENV = '${{ inputs.expected_commit }}';

test('runs only on a dispatch by iscekic on main, in the copy-secrets environment', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), [
    'mode',
    'expected_commit',
    'only',
  ]);
  assert.equal(workflow.on.workflow_dispatch.inputs.expected_commit.required, true);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.mode.options, ['copy', 'probe-login']);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, {
    group: 'copy-secrets-to-infisical',
    'cancel-in-progress': false,
  });
  assert.deepEqual(Object.keys(workflow.jobs), ['copy', 'probe-login']);
  for (const name of ['copy', 'probe-login']) {
    const job = workflow.jobs[name];
    assert.equal(job.needs, undefined, name);
    assert.equal(job.if, `${GATE} && inputs.mode == '${name}'`, name);
    assert.equal(job.environment, 'copy-secrets', name);
    assert.deepEqual(job.permissions, { 'id-token': 'write' }, name);
    assert.ok(job.steps[0].run.includes(`readonly AUDIENCE=${AUDIENCE}\n`), `${name}: audience`);
  }
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(job['runs-on'], 'ubuntu-24.04', name);
    assert.equal(job.steps.length, 1, `${name}: one step, no checkout and no action`);
    assert.equal(job.steps[0].uses, undefined, name);
    assert.equal(job.steps[0].shell, 'bash --noprofile --norc -euo pipefail {0}', name);
    // Inputs and values reach the script through env only, never through an expression.
    assert.doesNotMatch(job.steps[0].run, /\$\{\{/, name);
    // Every job refuses a dispatch whose expected_commit is not the run's commit, before any
    // network call.
    assert.equal(job.steps[0].env.EXPECTED_COMMIT, EXPECTED_COMMIT_ENV, name);
    const run = job.steps[0].run;
    assert.ok(run.includes(COMMIT_CHECK), `${name}: expected_commit is checked`);
    const firstRequest = run.indexOf('jwt=$(curl ');
    assert.ok(firstRequest >= 0, `${name}: OIDC token request`);
    assert.ok(run.indexOf(COMMIT_CHECK) < firstRequest, `${name}: checked before any request`);
  }
  assert.ok(workflow.jobs.copy['timeout-minutes'] <= 10);
  assert.ok(workflow.jobs['probe-login']['timeout-minutes'] <= 5);
});

// The job token cannot read an environment's settings (that needs the administration
// permission), so the operator reads copy-secrets back before dispatch and no job tries.
test('no job calls the environments API with the job token', () => {
  assert.doesNotMatch(workflowText, /github\.token|secrets\.GITHUB_TOKEN/);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.permissions.actions, undefined, name);
    assert.equal(job.permissions.administration, undefined, name);
    for (const [index, step] of job.steps.entries()) {
      const text = JSON.stringify(step);
      const where = `${name} step ${index}`;
      assert.doesNotMatch(text, /GH_TOKEN|GITHUB_TOKEN|GITHUB_API_URL|api\.github\.com/, where);
      assert.doesNotMatch(text, /\/environments\b|deployment-branch-policies/, where);
    }
  }
});

const IDENTITY_ENV = '${{ secrets.COPY_IDENTITY_ID }}';
const IDENTITY_EMPTY_ERROR =
  '::error::secret COPY_IDENTITY_ID of the copy-secrets environment is missing or empty';

// The script of a job up to its first request (the OIDC token request).
function beforeFirstRequest(run, name) {
  const end = run.indexOf('aud=$(');
  assert.ok(end >= 0 && end < run.indexOf('jwt=$(curl '), `${name}: aud precedes the OIDC request`);
  assert.equal(run.indexOf('aud=$(', end + 1), -1, `${name}: one aud`);
  return run.slice(0, end);
}

function runPrefix(prefix, identityId) {
  const sha = 'a'.repeat(40);
  return spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', prefix], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      EXPECTED_COMMIT: sha,
      GITHUB_SHA: sha,
      IDENTITY_ID: identityId,
      ONLY: '',
    },
  });
}

// The identity id exists only as a secret of the copy-secrets environment. A dispatch that
// auto-creates a deleted environment gets no secrets, so both jobs stop before any request.
test('both jobs take the identity id from the environment secret and refuse an empty one', () => {
  assert.doesNotMatch(workflowText, /inputs\.identity_id/);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const step = job.steps[0];
    assert.equal(step.env.IDENTITY_ID, IDENTITY_ENV, name);
    assert.ok(step.run.includes(`fail "${IDENTITY_EMPTY_ERROR.slice('::error::'.length)}"`), name);
    // The id reaches jq through $ENV and is never printed, only a hash prefix of it.
    assert.match(step.run, /jq -Rc '\{identityId: \$ENV\.IDENTITY_ID, jwt: \.\}'/, name);
    assert.doesNotMatch(step.run, /--arg id|echo "[^"\n]*\$IDENTITY_ID/, name);
    const prefix = beforeFirstRequest(step.run, name);
    const empty = runPrefix(prefix, '');
    assert.equal(empty.status, 1, `${name}: empty id refused`);
    assert.ok(
      empty.stdout.includes(IDENTITY_EMPTY_ERROR),
      `${name}: ${empty.stdout}${empty.stderr}`
    );
    const upper = runPrefix(prefix, '0000000A-0000-4000-8000-000000000000');
    assert.equal(upper.status, 1, `${name}: uppercase id refused`);
    assert.ok(
      upper.stdout.includes('::error::secret COPY_IDENTITY_ID is not a lowercase UUID'),
      name
    );
    const id = '0000000a-0000-4000-8000-000000000000';
    const valid = runPrefix(prefix, id);
    // A missing or failed hash stops the job instead of printing an empty value.
    assert.ok(
      step.run.includes(
        '[[ $h =~ ^[0-9a-f]{16}$ ]] || fail "identity id hash unavailable"\n' +
          'echo "identity_id_sha256=$h"\n'
      ),
      `${name}: the hash is checked before it is printed`
    );
    assert.match(
      valid.stdout,
      /^identity_id_sha256=[0-9a-f]{16}$/m,
      `${name}: ${valid.stdout}${valid.stderr}`
    );
    assert.ok(!valid.stdout.includes('COPY_IDENTITY_ID'), `${name}: a valid id passes the checks`);
    assert.ok(!valid.stdout.includes(id), `${name}: the id is not printed`);
  }
});

test('the probe job holds only the identity id secret', () => {
  assert.deepEqual(probeStep.env, {
    EXPECTED_COMMIT: EXPECTED_COMMIT_ENV,
    IDENTITY_ID: IDENTITY_ENV,
  });
  const secrets = [...JSON.stringify(workflow.jobs['probe-login']).matchAll(/secrets\.(\w+)/g)];
  assert.deepEqual(
    secrets.map(match => match[1]),
    ['COPY_IDENTITY_ID']
  );
});

test('the copy step binds only the copied secrets and creates only', () => {
  const secretEnv = Object.keys(copyStep.env)
    .filter(key => key.startsWith('V_'))
    .sort();
  const used = [...new Set(COPY_LIST.map(row => `V_${row.split(' ')[0]}`))].sort();
  assert.deepEqual(secretEnv, used);
  assert.deepEqual(
    Object.keys(copyStep.env).filter(key => !key.startsWith('V_')),
    ['EXPECTED_COMMIT', 'IDENTITY_ID', 'ONLY']
  );
  assert.equal(copyStep.env.IDENTITY_ID, IDENTITY_ENV);
  assert.equal(
    Object.values(copyStep.env).filter(binding => binding.includes('secrets.')).length,
    used.length + 1
  );
  const run = copyStep.run;
  // One POST per target to the v4 create endpoint; no update, delete or retry flag.
  assert.match(run, /"\$ORIGIN\/api\/v4\/secrets\/\$name"\) \|\| resp=/);
  assert.doesNotMatch(run, /-X\s|--request|PATCH|DELETE|--retry/);
  assert.match(run, /trap revoke EXIT/);
  assert.match(run, /api\/v1\/auth\/token\/revoke/);
  assert.match(run, /echo "COPY_VERIFY \$env \$path \$name match=true"/);
  // Values reach jq through $ENV, never through --arg.
  assert.doesNotMatch(run, /--arg [a-z]+ "\$\{!var\}"|\$V_[A-Z]/);
});

test('the header says to delete the workflow after its run', () => {
  assert.match(workflowText, /^# ONE-SHOT\. Delete this file/m);
});

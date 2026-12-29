import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = name => readFileSync(join(REPO_ROOT, '.github/workflows', name), 'utf8');
const WORKFLOW = read('infra-self-serve-apply.yml');
const [PLAN_JOB, CREATE_JOB] = WORKFLOW.split(/^(?= {2}(?:plan|create):\n)/m).slice(1);
const stepsOf = job => job.split(/^(?= {6}- name: )/m).slice(1);
const STEPS = stepsOf(CREATE_JOB);

function step(name) {
  const found = STEPS.find(text => text.startsWith(`      - name: ${name}\n`));
  assert.ok(found, `missing step: ${name}`);
  return found;
}
const PLAN = step('Plan again and compare with the approved list');
const MINT = step('Mint 15-minute Cloudflare token from STS');
const APPLY = step('Apply the checked plan');

/** The shell text of the apply step, without its YAML indentation. */
const APPLY_SCRIPT = APPLY.split('        run: |\n')[1].replace(/^ {10}/gm, '');
const PLAN_SCRIPT = 'bash infra/scripts/plan-self-serve.sh';

const FAKE_TOFU = `#!/usr/bin/env bash
echo "$1 token=\${CLOUDFLARE_API_TOKEN-unset}" >> "$FAKE_LOG"
case "$1" in
  plan) for arg in "$@"; do case "$arg" in -out=*) echo saved-plan > "\${arg#-out=}" ;; esac; done; grep -qE 'create|delete|update|forget' "$FAKE_JSON" && exit 2; exit 0 ;;
  show) cat "$FAKE_JSON" ;;
esac
`;

const create = (...names) => names.map(name => [name, ['create']]);

/** Runs the plan job, then the create job as GitHub would, with a stand-in for OpenTofu. */
function runJobs(planned, { atCreate = planned, beforeApply = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'self-serve-job-'));
  const at = name => join(dir, name);
  const run = (script, env) => {
    writeFileSync(at('output'), '');
    const result = spawnSync('bash', ['-e', '-c', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: at('output'),
        GITHUB_STEP_SUMMARY: at('summary'),
        TOFU_BIN: at('tofu'),
        FAKE_LOG: at('log'),
        FAKE_JSON: at('plan.json'),
        ...env,
      },
    });
    const lines = readFileSync(at('output'), 'utf8').trim().split('\n');
    return { ...result, outputs: Object.fromEntries(lines.map(line => line.split('='))) };
  };
  const setPlan = changes =>
    writeFileSync(
      at('plan.json'),
      JSON.stringify({
        format_version: '1.2',
        resource_changes: changes.map(([name, actions]) => ({
          address: `cloudflare_queue.${name}`,
          type: 'cloudflare_queue',
          change: {
            actions,
            after: {
              id: 'provider-value-id',
              queue_name: name,
              settings: { message_retention_period: 345600 },
            },
          },
        })),
      })
    );
  try {
    writeFileSync(at('tofu'), FAKE_TOFU, { mode: 0o755 });
    writeFileSync(at('log'), '');
    writeFileSync(at('summary'), '');
    setPlan(planned);
    const plan = run(PLAN_SCRIPT, {});
    const summary = readFileSync(at('summary'), 'utf8');
    let approved = null;
    let applied = null;
    if (plan.status === 0 && plan.outputs.digest) {
      setPlan(atCreate);
      approved = run(PLAN_SCRIPT, { APPROVED_DIGEST: plan.outputs.digest });
      if (approved.status === 0) {
        beforeApply(approved.outputs.plan_dir);
        applied = run(APPLY_SCRIPT, {
          PLAN_DIR: approved.outputs.plan_dir,
          PLAN_SHA256: approved.outputs.sha256,
          CLOUDFLARE_API_TOKEN: 'write-token',
        });
      }
    }
    return { plan, summary, approved, applied, log: readFileSync(at('log'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the summary shows the list, and only the apply sees the token', () => {
  const { plan, summary, approved, applied, log } = runJobs(create('b', 'a'));
  assert.equal(
    summary,
    '### Self-serve requests\n\n    create cloudflare_queue.a\n    create cloudflare_queue.b\n'
  );
  assert.equal(approved.status, 0, approved.stdout + approved.stderr);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const output = [
    plan.stdout,
    plan.stderr,
    summary,
    approved.stdout,
    approved.stderr,
    applied.stdout,
    applied.stderr,
  ].join('\n');
  for (const value of ['provider-value-id', '345600']) {
    assert.ok(!output.includes(value), `the run output holds provider value ${value}`);
  }
  const lines = log.trim().split('\n');
  assert.deepEqual(
    lines.map(line => line.split(' ')[0]),
    ['init', 'plan', 'show', 'init', 'plan', 'show', 'apply']
  );
  assert.deepEqual(
    lines.filter(line => line.includes('token=write-token')),
    ['apply token=write-token']
  );
});

test('a list that differs from the approved list is not applied', () => {
  for (const atCreate of [create('a', 'b'), create('b'), [['a', ['no-op']]]]) {
    const { approved, applied, log } = runJobs(create('a'), { atCreate });
    assert.equal(approved.status, 1, JSON.stringify(atCreate));
    assert.equal(approved.outputs.sha256, undefined);
    assert.equal(applied, null);
    assert.equal(log.includes('apply'), false);
  }
});

test('a plan file that changes after the check is not applied', () => {
  const { applied, log } = runJobs(create('a'), {
    beforeApply: dir => appendFileSync(join(dir, 'tfplan'), 'x'),
  });
  assert.equal(applied.status, 1);
  assert.match(applied.stdout, /The plan changed after the check/);
  assert.equal(log.includes('apply'), false);
});

test('a plan with another change stops both jobs', () => {
  for (const actions of [['delete'], ['create', 'delete'], ['update'], ['forget']]) {
    const bad = [...create('a'), ['b', actions]];
    const { plan } = runJobs(bad);
    assert.equal(plan.status, 1, actions.join());
    assert.equal(plan.outputs.digest, undefined);
    assert.equal(runJobs(create('a'), { atCreate: bad }).applied, null);
  }
});

test('an empty list asks for no approval and does not claim that resources exist', () => {
  const { plan, summary, approved } = runJobs([]);
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  assert.equal(plan.outputs.digest, '');
  assert.equal(approved, null);
  assert.match(summary, /the state records every request\. Cloudflare was not checked\./);
});

test('the write token exists only after the approved list and a passed check', () => {
  assert.match(WORKFLOW, /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}action:/m);
  assert.match(WORKFLOW, /^ {8}default: create$/m);
  assert.match(WORKFLOW, /^permissions: \{\}$/m);
  assert.match(CREATE_JOB, /^ {4}needs: plan$/m);
  assert.match(CREATE_JOB, /^ {4}environment: production-infra-apply$/m);
  assert.match(CREATE_JOB, /^ {4}if: needs\.plan\.outputs\.digest != '' && /m);
  for (const job of [PLAN_JOB, CREATE_JOB]) {
    assert.match(job, /^ {4}if: .* && github\.ref == 'refs\/heads\/main'$/m);
  }
  assert.match(PLAN, /APPROVED_DIGEST: \$\{\{ needs\.plan\.outputs\.digest \}\}/);
  assert.match(APPLY, /PLAN_SHA256: \$\{\{ steps\.plan\.outputs\.sha256 \}\}/);
  const order = [PLAN, MINT, APPLY].map(text => STEPS.indexOf(text));
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
  for (const text of [MINT, APPLY]) assert.doesNotMatch(text, /^ {8}if:/m);
  assert.deepEqual(
    STEPS.filter(text => text.includes('steps.sts.outputs.token }}')),
    [APPLY]
  );
});

test('the plan job has only the read-only account, no lock and no Cloudflare token', () => {
  assert.match(PLAN_JOB, /^ {4}environment: production$/m);
  assert.match(PLAN_JOB, /providers\/github-actions-drift$/m);
  assert.match(PLAN_JOB, /service_account: opentofu-drift@/);
  assert.match(PLAN_JOB, /TF_CLI_ARGS_plan: '-refresh=false -lock=false'/);
  assert.doesNotMatch(PLAN_JOB, /opentofu-cloud-iac@|sts-deploy-token|CLOUDFLARE_API_TOKEN/);
});

test('the create job signs in with the writing account in its approval environment', () => {
  assert.match(CREATE_JOB, /^ {4}environment: production-infra-apply$/m);
  assert.match(CREATE_JOB, /providers\/github-actions$/m);
  assert.match(
    CREATE_JOB,
    /service_account: opentofu-cloud-iac@kilocode\.iam\.gserviceaccount\.com/
  );
  assert.doesNotMatch(CREATE_JOB, /opentofu-drift@|providers\/github-actions-drift/);
});

test('the pull request workflow cannot request a token', () => {
  const workflow = read('infra-plan.yml');
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  assert.doesNotMatch(workflow, /id-token|environment:|secrets\.|sts-deploy-token/);
});

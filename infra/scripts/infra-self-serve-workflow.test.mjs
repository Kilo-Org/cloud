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
const STEPS = WORKFLOW.split(/^(?= {6}- name: )/m).slice(1);

function step(name) {
  const found = STEPS.find(text => text.startsWith(`      - name: ${name}\n`));
  assert.ok(found, `missing step: ${name}`);
  return found;
}
const PLAN = step('Plan and check that it only creates');
const MINT = step('Mint 15-minute Cloudflare token from STS');
const APPLY = step('Apply the checked plan');

/** The shell text of a step, without its YAML indentation. */
const script = text => text.split('        run: |\n')[1].replace(/^ {10}/gm, '');

const FAKE_TOFU = `#!/usr/bin/env bash
echo "$1 token=\${CLOUDFLARE_API_TOKEN-unset} \${TF_CLI_ARGS_plan-}" >> "$FAKE_LOG"
case "$1" in
  plan) for arg in "$@"; do case "$arg" in -out=*) echo saved-plan > "\${arg#-out=}" ;; esac; done; exit 2 ;;
  show) cat "$FAKE_JSON" ;;
esac
`;

/** Runs the plan step, then the apply step as GitHub would, with a stand-in for OpenTofu. */
function runJob(actions, { beforeApply = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'self-serve-job-'));
  try {
    const at = name => join(dir, name);
    writeFileSync(at('tofu'), FAKE_TOFU, { mode: 0o755 });
    writeFileSync(at('log'), '');
    writeFileSync(at('output'), '');
    const address = 'cloudflare_queue.self_serve["a"]';
    const resource = { address, type: 'cloudflare_queue', change: { actions } };
    writeFileSync(
      at('plan.json'),
      JSON.stringify({ format_version: '1.2', resource_changes: [resource] })
    );
    const run = (text, env) =>
      spawnSync('bash', ['-e', '-c', script(text)], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: at('output'),
          TOFU_BIN: at('tofu'),
          FAKE_LOG: at('log'),
          FAKE_JSON: at('plan.json'),
          ...env,
        },
      });
    const planned = run(PLAN, { TF_CLI_ARGS_plan: '-refresh=false' });
    const outputs = Object.fromEntries(
      readFileSync(at('output'), 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split('='))
    );
    let applied = null;
    if (planned.status === 0 && outputs.sha256) {
      beforeApply(outputs.plan_dir);
      applied = run(APPLY, {
        PLAN_DIR: outputs.plan_dir,
        PLAN_SHA256: outputs.sha256,
        CLOUDFLARE_API_TOKEN: 'write-token',
      });
    }
    return { planned, outputs, applied, log: readFileSync(at('log'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a create plan is applied, and only the apply sees the token', () => {
  const { planned, applied, log } = runJob(['create']);
  assert.equal(planned.status, 0, planned.stderr);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.deepEqual(
    log
      .trim()
      .split('\n')
      .map(line => line.trim()),
    [
      'init token=unset -refresh=false',
      'plan token=unset -refresh=false',
      'show token=unset -refresh=false',
      'apply token=write-token',
    ]
  );
});

test('a plan that changes after the check is not applied', () => {
  const { applied, log } = runJob(['create'], {
    beforeApply: dir => appendFileSync(join(dir, 'tfplan'), 'x'),
  });
  assert.equal(applied.status, 1);
  assert.match(applied.stdout, /The plan changed after the check/);
  assert.equal(log.includes('apply'), false);
});

test('a plan that deletes gives no digest, so no token is minted', () => {
  for (const actions of [['delete'], ['create', 'delete'], ['update'], ['forget']]) {
    const { planned, outputs, applied } = runJob(actions);
    assert.equal(planned.status, 1, actions.join());
    assert.equal(outputs.sha256, undefined);
    assert.equal(applied, null);
  }
});

test('the write token exists only after sign-in, approval and a passed check', () => {
  assert.match(WORKFLOW, /^on:\n {2}workflow_dispatch:\n\npermissions: \{\}\n/m);
  assert.match(WORKFLOW, /^ {4}environment: production-infra-apply$/m);
  assert.match(WORKFLOW, /^ {4}if: .* && github\.ref == 'refs\/heads\/main'$/m);
  const order = [step('Authenticate to Google Cloud (GCS state)'), PLAN, MINT, APPLY].map(text =>
    STEPS.indexOf(text)
  );
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
  for (const text of [MINT, APPLY]) {
    assert.match(text, /^ {8}if: steps\.plan\.outputs\.sha256 != ''$/m);
  }
  assert.deepEqual(
    STEPS.filter(text => text.includes('steps.sts.outputs.token }}')),
    [APPLY]
  );
  assert.match(PLAN, /^ {10}TF_CLI_ARGS_plan: '-refresh=false'$/m);
  assert.match(APPLY, /PLAN_SHA256: \$\{\{ steps\.plan\.outputs\.sha256 \}\}/);
});

test('the pull request workflow cannot request a token', () => {
  const workflow = read('infra-plan.yml');
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  assert.doesNotMatch(workflow, /id-token|environment:|secrets\.|sts-deploy-token/);
});

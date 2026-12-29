import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const WORKFLOW = fileURLToPath(new URL('../../.github/workflows/infra-apply.yml', import.meta.url));
const PLAN_WORKFLOW = fileURLToPath(
  new URL('../../.github/workflows/infra-plan.yml', import.meta.url)
);

function sections() {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  const driftStart = workflow.indexOf('\n  drift:\n');
  const notifyStart = workflow.indexOf('\n  notify:\n');
  const applyStart = workflow.indexOf('\n  apply:\n');
  assert.ok(driftStart !== -1 && notifyStart > driftStart && applyStart > notifyStart);
  return {
    workflow,
    drift: workflow.slice(driftStart, notifyStart),
    notify: workflow.slice(notifyStart, applyStart),
    apply: workflow.slice(applyStart),
  };
}

test('drift workflow is scheduled, plan-only, lock-free, and reports one summary output', () => {
  const { workflow, drift } = sections();
  assert.match(workflow, /^\s*schedule:\s*$/m);
  assert.match(workflow, /cron:\s*['"]0 6 \* \* \*['"]/);
  assert.match(
    workflow,
    /^concurrency:\n(?:  #.*\n)?  group: infra-\$\{\{ github\.event_name \}\}-\$\{\{ inputs\.mode \|\| 'scheduled' \}\}\n  cancel-in-progress: false$/m
  );
  assert.equal(/group:\s*infra-apply/.test(workflow), false, 'scheduled runs need their own group');
  assert.match(
    workflow,
    /^env:\n(?:  #.*\n)*  INFRA_DRIFT_ROOTS: \|\n    infra\/gcp\n    infra\/vercel\n    infra\n\nconcurrency:\n/m,
    'only roots with a proven clean plan and a scheduled token are planned'
  );
  assert.equal(/\bpull_request:/.test(workflow), false);
  assert.equal(workflow.includes('upload-artifact'), false, 'drift uploads no artifact');
  assert.equal(workflow.includes('download-artifact'), false, 'notify downloads no artifact');

  assert.match(
    drift,
    /^  drift:\n    name: .*\n    if: github\.event_name == 'schedule' && github\.repository == 'Kilo-Org\/cloud' && github\.ref == 'refs\/heads\/main'$/m
  );
  assert.match(drift, /timeout-minutes: 30/);
  assert.match(drift, /environment: production/);
  assert.match(drift, /^    permissions:\n      contents: read\n      id-token: write$/m);
  assert.match(drift, /^    outputs:\n      summary: \$\{\{ steps\.plan\.outputs\.summary \}\}$/m);
  assert.equal(drift.includes('Record run attempt'), false);
  assert.equal(drift.includes('github.run_attempt'), false);
  assert.match(drift, /google-github-actions\/auth@/);
  assert.match(drift, /providers\/github-actions-drift/);
  assert.match(drift, /service_account: opentofu-drift@kilocode\.iam\.gserviceaccount\.com/);
  assert.equal(
    drift.includes('opentofu-cloud-iac@'),
    false,
    'drift never uses the writing account'
  );
  assert.match(drift, /TF_CLI_ARGS_plan: '-lock=false'/);
  assert.match(drift, /plan-report\.mjs plan/);
  assert.equal(drift.includes('plan-report.mjs apply'), false);
  assert.equal(drift.includes('--hash-attributes'), false);
  assert.equal(drift.includes('inputs.'), false);
});

test('drift job isolates each root and writes root, state, and counts to one summary output', () => {
  const { drift } = sections();
  const exchangeStart = drift.indexOf('- name: Exchange the GitHub OIDC token for a Vercel token');
  const planStart = drift.indexOf('- name: Plan each drift root');
  const cleanupStart = drift.indexOf('- name: Remove private plan files');
  assert.ok(exchangeStart !== -1 && planStart > exchangeStart && cleanupStart > planStart);
  const exchange = drift.slice(exchangeStart, planStart);
  assert.match(exchange, /if: contains\(env\.INFRA_DRIFT_ROOTS, 'infra\/vercel'\)/);
  assert.match(exchange, /continue-on-error: true/);
  assert.match(exchange, /policy-id: pol_e9e54193-ff42-4911-98f3-2243f5588bbb/);

  const plan = drift.slice(planStart, cleanupStart);
  assert.match(plan, /id: plan/);
  assert.match(plan, /VERCEL_API_TOKEN: \$\{\{ steps\.vercel_oidc\.outputs\.token \}\}/);
  assert.equal(
    drift.slice(exchangeStart, planStart).includes('steps.vercel_oidc.outputs.token'),
    false
  );
  assert.equal(drift.slice(cleanupStart).includes('steps.vercel_oidc.outputs.token'), false);
  assert.match(plan, /while IFS= read -r root; do/);
  assert.match(plan, /done <<< "\$INFRA_DRIFT_ROOTS"/);
  assert.match(plan, /set \+e/);
  assert.match(plan, /cat "\$report"/, 'the run log carries the full masked report');
  assert.match(plan, /printf '%s clean %s\\n' "\$root" "\$counts" >> "\$summary"/);
  assert.match(plan, /printf '%s drift %s\\n' "\$root" "\$counts" >> "\$summary"/);
  assert.match(plan, /printf '%s unchecked -\\n' "\$root" >> "\$summary"/);
  assert.match(plan, /failed=1/);
  assert.equal(
    plan.match(/^\s*exit\b/gm)?.length,
    1,
    'the loop must not exit on the first failing root'
  );
  assert.match(plan, /^\s*exit "\$failed"$/m);
  assert.match(plan, /summary<<__INFRA_DRIFT_SUMMARY__/);
  assert.match(plan, />> "\$GITHUB_OUTPUT"/);
  assert.equal(plan.includes('plan-report.mjs apply'), false);
  assert.match(
    plan,
    /CLOUDFLARE_API_TOKEN="\$cloudflare_token" timeout 180s node infra\/scripts\/inventory\.mjs --plan "\$plan_dir\/tfplan\.json" --self-serve infra\/self-serve\/resources\.auto\.tfvars\.json --exceptions infra\/inventory-exceptions\.json --retention infra\/r2-retention\.json/
  );
  assert.ok(
    plan.indexOf('inventory.mjs') < plan.indexOf('rm -rf -- "$plan_dir"'),
    'inventory runs before the plan folder is deleted'
  );
  assert.match(plan, /cat "\$inventory_report" >> "\$summary"/);
});

test('notify job has no cloud credentials, no artifact actions, and logs drift posts', () => {
  const { notify } = sections();
  assert.match(notify, /needs: drift/);
  assert.match(
    notify,
    /if: always\(\) && github\.event_name == 'schedule' && github\.repository == 'Kilo-Org\/cloud' && github\.ref == 'refs\/heads\/main'/
  );
  assert.match(notify, /^    permissions:\n      contents: read$/m);
  assert.equal(notify.includes('actions: read'), false);
  assert.equal(notify.includes('id-token: write'), false);
  assert.equal(notify.includes('actions: write'), false);
  assert.equal(
    /google-github-actions\/auth|vercel-oidc-token|sts-deploy-token|CLOUDFLARE_API_TOKEN|VERCEL_API_TOKEN/.test(
      notify
    ),
    false
  );
  assert.equal(notify.includes('download-artifact'), false);
  assert.equal(notify.includes('upload-artifact'), false);
  assert.equal(notify.includes('fingerprint'), false);
  assert.equal(notify.includes('infra-drift-reported-'), false);

  const notifyStep = notify.slice(notify.indexOf('- name: Notify Slack on drift'));
  assert.match(
    notifyStep,
    /DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL: \$\{\{ secrets\.DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL \}\}/
  );
  assert.match(notifyStep, /DRIFT_SUMMARY: \$\{\{ needs\.drift\.outputs\.summary \}\}/);
  assert.match(notifyStep, /DRIFT_RESULT: \$\{\{ needs\.drift\.result \}\}/);
  assert.match(notifyStep, /--label cloud/);
  assert.match(notifyStep, /--roots "\$INFRA_DRIFT_ROOTS"/);
  assert.match(notifyStep, /--summary "\$DRIFT_SUMMARY"/);
  assert.match(notifyStep, /--result "\$DRIFT_RESULT"/);
  assert.match(notifyStep, /--webhook-env DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL/);
  assert.match(notifyStep, /drift-notify\.mjs/);
});

test('manual apply remains workflow_dispatch only and lock-preserving', () => {
  const { apply } = sections();
  assert.match(
    apply,
    /^  apply:\n    name: .*\n    if: github\.event_name == 'workflow_dispatch' && github\.repository == 'Kilo-Org\/cloud' && github\.ref == 'refs\/heads\/main'$/m
  );
  const planStart = apply.indexOf('- name: Plan and report');
  const guard = apply.indexOf('- name: Enforce no-destroy plan guard');
  assert.ok(planStart !== -1 && guard > planStart);
  assert.match(
    apply.slice(planStart, guard),
    /TF_CLI_ARGS_plan: \$\{\{ inputs\.mode == 'plan' && '-lock=false' \|\| '' \}\}/
  );
  const importStep = apply.slice(
    apply.indexOf('- name: Enforce import-only apply'),
    apply.indexOf('# A slow plan')
  );
  assert.match(
    importStep,
    /^\s*- name: Enforce import-only apply\n\s+if: inputs\.mode == 'apply'$/m
  );
  const applyStep = apply.slice(apply.indexOf('- name: Apply plan'));
  assert.match(applyStep, /^\s*- name: Apply plan\n\s+if: inputs\.mode == 'apply'$/m);
  assert.equal(apply.includes('drift-notify.mjs'), false);
  assert.match(apply, /providers\/github-actions\n/);
  assert.match(apply, /service_account: opentofu-cloud-iac@kilocode\.iam\.gserviceaccount\.com/);
  assert.equal(apply.includes('github-actions-drift'), false);
});

test('infra-plan workflow runs the shared node scripts and tests instead of the shell guard', () => {
  const workflow = readFileSync(PLAN_WORKFLOW, 'utf8');
  assert.match(workflow, /node --test infra\/scripts\/\*\.test\.mjs/);
  assert.equal(workflow.includes('check-plan-no-destroy.sh'), false);
});

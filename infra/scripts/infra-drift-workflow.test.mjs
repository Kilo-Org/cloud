import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const WORKFLOW = fileURLToPath(new URL('../../.github/workflows/infra-apply.yml', import.meta.url));
const PLAN_WORKFLOW = fileURLToPath(
  new URL('../../.github/workflows/infra-plan.yml', import.meta.url)
);

test('workflow keeps scheduled runs plan-only, locked-off, and uploads the fingerprint after posting', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  assert.match(workflow, /^\s*schedule:\s*$/m);
  assert.match(workflow, /cron:\s*['"]0 6 \* \* \*['"]/);
  assert.match(
    workflow,
    /^concurrency:\n(?:  #.*\n)?  group: infra-\$\{\{ github\.event_name \}\}-\$\{\{ inputs\.mode \|\| 'scheduled' \}\}\n  cancel-in-progress: false$/m
  );
  assert.equal(/group:\s*infra-apply/.test(workflow), false, 'scheduled runs need their own group');
  assert.match(
    workflow,
    /# Separate groups and manual keying by mode: one pending run per group, so a new plan cannot cancel a waiting apply\./
  );
  assert.match(
    workflow,
    /^env:\n  # infra\/vercel joins after a manual plan on main proves the token exchange and the policy owner confirms the `schedule` event\.\n  INFRA_DRIFT_ROOTS: \|\n    infra\/gcp\n$/m,
    'the drift roots are a one-line list with Vercel held out'
  );
  assert.equal(
    /\n    infra\n/.test(workflow),
    false,
    'the Cloudflare root stays out of scheduled runs'
  );
  assert.equal(
    /\n    infra\/vercel\n/.test(workflow),
    false,
    'the Vercel root joins only after the manual plan and policy check'
  );
  assert.match(workflow, /^\s+TF_CLI_ARGS_plan: '-lock=false'$/m);
  assert.match(workflow, /plan-report\.mjs plan/);
  assert.match(workflow, /plan-report\.mjs apply/);
  assert.match(workflow, /check-plan-no-destroy\.mjs/);
  assert.equal(workflow.includes('check-plan-no-destroy.sh'), false);
  assert.equal(/\bpull_request:/.test(workflow), false);
  assert.equal(
    workflow.split('infra-drift-reported-').length - 1,
    1,
    'only the notify job stores a fingerprint'
  );

  const driftStart = workflow.indexOf('\n  drift:\n');
  const notifyStart = workflow.indexOf('\n  notify:\n');
  const applyStart = workflow.indexOf('\n  apply:\n');
  assert.ok(driftStart !== -1 && notifyStart > driftStart && applyStart > notifyStart);
  const drift = workflow.slice(driftStart, notifyStart);
  const notify = workflow.slice(notifyStart, applyStart);
  const apply = workflow.slice(applyStart);

  assert.match(
    workflow,
    /^  drift:\n    name: .*\n    if: github\.event_name == 'schedule' && github\.repository == 'Kilo-Org\/cloud' && github\.ref == 'refs\/heads\/main'$/m
  );
  assert.match(drift, /timeout-minutes: 30/);
  assert.match(drift, /environment: production/);
  assert.match(drift, /permissions:\n\s+contents: read\n\s+id-token: write/);
  assert.match(drift, /^    outputs:\n      attempt: \$\{\{ steps\.meta\.outputs\.attempt \}\}$/m);
  const metaStart = drift.indexOf('- name: Record run attempt');
  const checkoutStart = drift.indexOf('- name: Checkout code');
  assert.ok(metaStart !== -1 && checkoutStart > metaStart, 'attempt is recorded before checkout');
  const metaStep = drift.slice(metaStart, checkoutStart);
  assert.match(metaStep, /id: meta/);
  assert.match(metaStep, /RUN_ATTEMPT: \$\{\{ github\.run_attempt \}\}/);
  assert.match(metaStep, /attempt=%s/);
  assert.match(drift, /google-github-actions\/auth@/);
  const exchangeStart = drift.indexOf('- name: Exchange the GitHub OIDC token for a Vercel token');
  const exchangeEnd = drift.indexOf('- name: Plan each drift root');
  assert.ok(exchangeStart !== -1 && exchangeEnd > exchangeStart);
  const exchange = drift.slice(exchangeStart, exchangeEnd);
  assert.match(exchange, /if: contains\(env\.INFRA_DRIFT_ROOTS, 'infra\/vercel'\)/);
  assert.match(exchange, /continue-on-error: true/);
  assert.match(exchange, /policy-id: pol_e9e54193-ff42-4911-98f3-2243f5588bbb/);

  const planStart = drift.indexOf('- name: Plan each drift root');
  const uploadStart = drift.indexOf('- name: Upload drift reports');
  const cleanupStart = drift.indexOf('- name: Remove private plan files');
  assert.ok(planStart !== -1 && uploadStart > planStart && cleanupStart > uploadStart);
  const planStep = drift.slice(planStart, uploadStart);
  assert.match(planStep, /VERCEL_API_TOKEN: \$\{\{ steps\.vercel_oidc\.outputs\.token \}\}/);
  assert.equal(
    drift.slice(exchangeEnd, planStart).includes('steps.vercel_oidc.outputs.token'),
    false
  );
  assert.equal(drift.slice(uploadStart).includes('steps.vercel_oidc.outputs.token'), false);
  assert.match(planStep, /unset VERCEL_API_TOKEN/);
  assert.match(
    planStep,
    /VERCEL_API_TOKEN="\$vercel_token" node infra\/scripts\/plan-report\.mjs plan/
  );
  assert.equal(
    planStep.match(/--hash-attributes/g)?.length,
    2,
    'scheduled reports hash attribute names in both root branches'
  );
  assert.match(planStep, /while IFS= read -r root; do/);
  assert.match(planStep, /done <<< "\$INFRA_DRIFT_ROOTS"/);
  assert.match(planStep, /set \+e/);
  assert.match(planStep, /failed=1/);
  assert.equal(
    planStep.match(/^\s*exit\b/gm)?.length,
    1,
    'the loop must not exit on the first failing root'
  );
  assert.match(planStep, /^\s*exit "\$failed"$/m);
  assert.equal(planStep.includes('plan-report.mjs apply'), false);
  assert.equal(planStep.includes('inputs.'), false);

  const uploadStep = drift.slice(uploadStart, cleanupStart);
  assert.match(uploadStep, /if: always\(\)/);
  assert.match(uploadStep, /continue-on-error: true/);
  assert.match(uploadStep, /overwrite: true/);
  assert.match(uploadStep, /name: infra-drift-reports-\$\{\{ github\.run_attempt \}\}/);
  assert.match(uploadStep, /plan-report-\*\.txt/);
  assert.equal(uploadStep.includes('tfplan'), false);

  assert.match(
    notify,
    /if: always\(\) && github\.event_name == 'schedule' && github\.repository == 'Kilo-Org\/cloud' && github\.ref == 'refs\/heads\/main'/
  );
  assert.match(notify, /permissions:\n\s+contents: read\n\s+actions: read\n/);
  assert.equal(notify.includes('id-token: write'), false);
  assert.equal(notify.includes('actions: write'), false);
  assert.equal(
    /google-github-actions\/auth|vercel-oidc-token|sts-deploy-token|CLOUDFLARE_API_TOKEN|VERCEL_API_TOKEN/.test(
      notify
    ),
    false
  );
  const downloadStart = notify.indexOf('- name: Download drift reports');
  const notifyStepStart = notify.indexOf('- name: Notify Slack on drift');
  assert.ok(downloadStart !== -1 && notifyStepStart > downloadStart);
  const downloadStep = notify.slice(downloadStart, notifyStepStart);
  assert.match(downloadStep, /if: needs\.drift\.outputs\.attempt != ''/);
  assert.match(downloadStep, /continue-on-error: true/);
  assert.match(
    downloadStep,
    /name: infra-drift-reports-\$\{\{ needs\.drift\.outputs\.attempt \}\}/
  );
  const notifyStep = notify.slice(
    notifyStepStart,
    notify.indexOf('- name: Record reported drift fingerprint')
  );
  assert.match(notifyStep, /--label cloud/);
  assert.match(notifyStep, /--webhook-env DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL/);
  assert.match(
    notifyStep,
    /DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL: \$\{\{ secrets\.DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL \}\}/
  );
  assert.match(notifyStep, /while IFS= read -r root; do/);
  assert.match(notifyStep, /drift-notify\.mjs/);
  const notifyStepIndex = notify.indexOf('drift-notify.mjs');
  const fingerprintUploadIndex = notify.indexOf(
    'infra-drift-reported-${{ steps.notify.outputs.fingerprint }}'
  );
  assert.ok(notifyStepIndex !== -1 && fingerprintUploadIndex !== -1);
  assert.ok(notifyStepIndex < fingerprintUploadIndex, 'upload must come after posting');
  const fingerprintStep = notify.slice(notify.lastIndexOf('- name:', fingerprintUploadIndex));
  assert.match(fingerprintStep, /if: steps\.notify\.outputs\.post == 'true'/);
  assert.match(fingerprintStep, /overwrite: true/);
  assert.match(
    fingerprintStep,
    /name: infra-drift-reported-\$\{\{ steps\.notify\.outputs\.fingerprint \}\}/
  );
  assert.match(fingerprintStep, /path: \$\{\{ runner\.temp \}\}\/drift-fingerprint\.txt/);
  assert.equal(fingerprintStep.includes('always()'), false);

  assert.match(
    apply,
    /^  apply:\n    name: .*\n    if: github\.event_name == 'workflow_dispatch' && github\.repository == 'Kilo-Org\/cloud' && github\.ref == 'refs\/heads\/main'$/m
  );
  const applyStep = apply.slice(apply.indexOf('- name: Apply plan'));
  assert.match(
    applyStep,
    /^\s*- name: Apply plan\n\s+if: github\.event_name == 'workflow_dispatch' && inputs\.mode == 'apply'/m
  );
  const manualPlanStart = apply.indexOf('- name: Plan and report');
  const manualPlanGuard = apply.indexOf('- name: Enforce no-destroy plan guard');
  assert.ok(manualPlanStart !== -1 && manualPlanGuard > manualPlanStart);
  const manualPlanStep = apply.slice(manualPlanStart, manualPlanGuard);
  assert.match(
    manualPlanStep,
    /TF_CLI_ARGS_plan: \$\{\{ inputs\.mode == 'plan' && '-lock=false' \|\| '' \}\}/
  );
  const importGuard = apply.slice(apply.indexOf('- name: Enforce import-only apply'));
  assert.match(
    importGuard.slice(0, 300),
    /if: github\.event_name == 'workflow_dispatch' && inputs\.mode == 'apply'/
  );
  assert.equal(apply.includes('drift-notify.mjs'), false);
  assert.equal(apply.includes('infra-drift-reported-'), false);
});

test('infra-plan workflow runs the shared node scripts and tests instead of the shell guard', () => {
  const workflow = readFileSync(PLAN_WORKFLOW, 'utf8');
  assert.match(workflow, /node --test infra\/scripts\/\*\.test\.mjs/);
  assert.equal(workflow.includes('check-plan-no-destroy.sh'), false);
});

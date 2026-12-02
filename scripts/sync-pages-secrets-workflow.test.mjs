import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';

const root = new URL('..', import.meta.url);
const workflowPath = fileURLToPath(new URL('.github/workflows/sync-pages-secrets.yml', root));
const deployWorkersPath = fileURLToPath(
  new URL('.github/workflows/deploy-workers.yml', root)
);
const workflow = load(readFileSync(workflowPath, 'utf8'));

test('the sync is a dispatch-only workflow, never a deploy', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.jobs.sync.environment, 'deploy-pages-dev');
  assert.equal(workflow.jobs.sync.permissions['id-token'], 'write');
  assert.match(workflow.jobs.sync.if, /github\.repository == 'Kilo-Org\/cloud'/);
  assert.match(workflow.jobs.sync.if, /github\.ref == 'refs\/heads\/main'/);
});

test('both exact selectors gate every credentialed step before checkout', () => {
  const steps = workflow.jobs.sync.steps;
  assert.equal(steps[0].name, 'Check Pages secret source');
  assert.deepEqual(steps[0].env, {
    PAGES_SECRETS_SOURCE: '${{ vars.PAGES_SECRETS_SOURCE }}',
    DEPLOY_TOKEN_SOURCE: '${{ vars.DEPLOY_TOKEN_SOURCE_PRODUCTION || vars.DEPLOY_TOKEN_SOURCE }}',
  });
  assert.match(steps[0].run, /\$\{PAGES_SECRETS_SOURCE-\}" != sts/);
  assert.match(steps[0].run, /\$\{DEPLOY_TOKEN_SOURCE-\}" != sts/);
  const checkout = steps.findIndex(step => step.name === 'Checkout code');
  assert.ok(checkout > 0, 'the gate precedes checkout');
  for (const step of steps.slice(checkout)) {
    if (step.name === 'Revoke the deploy token') continue;
    assert.equal(step.if, "steps.pages_source.outputs.enabled == 'true'", step.name);
  }
  const sync = steps.find(step => step.name === 'Sync Pages Worker secrets from STS');
  assert.match(sync.run, /scripts\/ci\/pages-worker-secrets\.mjs/);
  assert.equal(sync.env.PAGES_SECRETS_WORKLOAD, 'ci-deploy-pages-dev');
});

test('the workflow uploads no code and never runs a deploy', () => {
  for (const step of workflow.jobs.sync.steps) {
    assert.doesNotMatch(step.uses ?? '', /cloudflare\/wrangler-action/, step.name);
    assert.doesNotMatch(
      step.run ?? '',
      /wrangler deploy|pnpm run deploy|deploy-bundle\.mjs/,
      step.name
    );
  }
});

test('deploy-workers.yml still matches main', t => {
  let main;
  try {
    main = execFileSync('git', ['show', 'origin/main:.github/workflows/deploy-workers.yml'], {
      cwd: fileURLToPath(root),
      encoding: 'utf8',
    });
  } catch {
    return t.skip('origin/main is not available in this checkout');
  }
  assert.equal(readFileSync(deployWorkersPath, 'utf8'), main);
});

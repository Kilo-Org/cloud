import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';

const root = new URL('..', import.meta.url);
const workflowPath = fileURLToPath(new URL('.github/workflows/sync-pages-secrets.yml', root));
const workflow = load(readFileSync(workflowPath, 'utf8'));

test('the sync is a dispatch-only workflow with one unlocked gate and one locked sync', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.concurrency, undefined);
  assert.equal(workflow.jobs.gate.concurrency, undefined);
  assert.equal(workflow.jobs.gate.environment, undefined);
  assert.deepEqual(workflow.jobs.gate.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs.sync.concurrency, {
    group: 'deploy-workers-production',
    'cancel-in-progress': false,
    queue: 'max',
  });
  assert.equal(workflow.jobs.sync.environment, 'deploy-pages-dev');
  assert.equal(workflow.jobs.sync.permissions['id-token'], 'write');
  for (const job of [workflow.jobs.gate, workflow.jobs.sync]) {
    assert.match(job.if, /github\.repository == 'Kilo-Org\/cloud'/);
    assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  }
});

test('the unprivileged gate admits the locked sync job only through its boolean output', () => {
  const gate = workflow.jobs.gate;
  assert.deepEqual(gate.steps.map(step => step.name), ['Check Pages secret source']);
  assert.equal(gate.outputs.enabled, '${{ steps.pages_source.outputs.enabled }}');
  const step = gate.steps[0];
  assert.deepEqual(step.env, {
    PAGES_SECRETS_SOURCE: '${{ vars.PAGES_SECRETS_SOURCE }}',
    DEPLOY_TOKEN_SOURCE: '${{ vars.DEPLOY_TOKEN_SOURCE_PRODUCTION || vars.DEPLOY_TOKEN_SOURCE }}',
  });
  assert.match(step.run, /\$\{PAGES_SECRETS_SOURCE-\}" != sts/);
  assert.match(step.run, /\$\{DEPLOY_TOKEN_SOURCE-\}" != sts/);
  assert.equal(workflow.jobs.sync.needs, 'gate');
  assert.equal(workflow.jobs.sync.if, "needs.gate.outputs.enabled == 'true'");
  assert.equal(gate.steps.some(step => step.uses), false, 'the gate runs no action');
  const sync = workflow.jobs.sync.steps.find(
    step => step.name === 'Sync Pages Worker secrets from STS'
  );
  assert.match(sync.run, /scripts\/ci\/pages-worker-secrets\.mjs/);
  assert.equal(sync.env.PAGES_SECRETS_WORKLOAD, 'ci-deploy-pages-dev');
  assert.equal(sync.env.CLOUDFLARE_ACCOUNT_ID, 'e115e769bcdd4c3d66af59d3332cb394');
});

test('the workflow uploads no code and never runs a deploy', () => {
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps) {
      assert.doesNotMatch(step.uses ?? '', /cloudflare\/wrangler-action/, step.name);
      assert.doesNotMatch(
        step.run ?? '',
        /wrangler deploy|pnpm run deploy|pnpm install|deploy-bundle\.mjs/,
        step.name
      );
    }
  }
});

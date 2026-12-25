import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const WORKFLOW = readFileSync(
  new URL('../../.github/workflows/infra-plan.yml', import.meta.url),
  'utf8'
);
const TEST_FILE = readFileSync(
  new URL('../self-serve/self_serve.tftest.hcl', import.meta.url),
  'utf8'
);

test('infra-plan stays read-only and credential-free for fork pull requests', () => {
  assert.match(WORKFLOW, /^permissions:\n  contents: read\n/m);
  assert.equal(WORKFLOW.includes('id-token'), false);
  assert.equal(WORKFLOW.includes('secrets.'), false);
  assert.equal(WORKFLOW.includes('google-github-actions/auth'), false);
  assert.equal(WORKFLOW.includes('sts-deploy-token'), false);
  // pull_request runs use the base repository as github.repository, so fork PRs are included.
  assert.match(WORKFLOW, /if: github\.repository == 'Kilo-Org\/cloud'/);
  assert.equal(WORKFLOW.includes('head.repo'), false);
});

test('validate job runs the self-serve diff and mocked plan on pull requests', () => {
  assert.match(WORKFLOW, /infra\/self-serve/);
  assert.match(
    WORKFLOW,
    /- name: Check self-serve resource diff\n {8}if: github\.event_name == 'pull_request'/
  );
  assert.match(WORKFLOW, /node infra\/scripts\/check-self-serve-diff\.mjs/);
  assert.match(
    WORKFLOW,
    /- name: Run credential-free self-serve plan test \(mocked Cloudflare provider\)\n {8}if: github\.event_name == 'pull_request'/
  );
  assert.match(WORKFLOW, /tofu test -verbose/);
  assert.match(WORKFLOW, /GITHUB_STEP_SUMMARY/);
  assert.equal(WORKFLOW.includes('CLOUDFLARE_API_TOKEN:'), false);
  assert.match(TEST_FILE, /mock_provider "cloudflare"/);
});

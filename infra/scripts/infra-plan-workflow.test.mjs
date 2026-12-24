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

function job(name) {
  const lines = WORKFLOW.split('\n');
  const start = lines.findIndex(line => line === `  ${name}:`);
  assert.notEqual(start, -1, `missing job ${name}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [A-Za-z0-9_-]+:$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('infra-plan stays read-only and credential-free for fork pull requests', () => {
  assert.match(WORKFLOW, /^permissions:\n  contents: read\n/m);
  assert.equal(WORKFLOW.includes('id-token'), false);
  assert.equal(WORKFLOW.includes('secrets.'), false);
  assert.equal(WORKFLOW.includes('google-github-actions/auth'), false);
  assert.equal(WORKFLOW.includes('sts-deploy-token'), false);
});

test('self-serve job runs on pull requests and checks diff plus mocked plan', () => {
  const selfServe = job('self-serve');
  assert.match(selfServe, /if: github\.event_name == 'pull_request'/);
  assert.equal(selfServe.includes('head.repo'), false);
  assert.match(selfServe, /node infra\/scripts\/check-self-serve-diff\.mjs/);
  assert.match(selfServe, /tofu test -verbose/);
  assert.match(selfServe, /GITHUB_STEP_SUMMARY/);
  assert.equal(selfServe.includes('CLOUDFLARE_API_TOKEN:'), false);
  assert.match(TEST_FILE, /mock_provider "cloudflare"/);
});

test('validate job validates the self-serve root', () => {
  assert.match(job('validate'), /infra\/self-serve/);
});

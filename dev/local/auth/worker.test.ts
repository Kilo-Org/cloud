import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { localWorkloads } from './local-workloads.js';
import { localWorkers, renderLocalWorker } from './worker.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

void test('local Code Review keeps the legacy Cloud Agent Next sender', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/code-review-infra'), 0);
  assert.equal(
    config.vars?.ENVIRONMENT,
    'development',
    'the local profile must not inherit production and pin the caller to STS'
  );
  assert.equal(
    config.vars?.CLOUD_AGENT_NEXT_CALLER_AUTH,
    undefined,
    'the dropped legacy switch leaves the caller on the shared key'
  );
});

void test('local Code Review receives the shared secrets its verifiers read', () => {
  const granted = localWorkloads['kilo-code-review-worker']?.secrets ?? [];
  assert.ok(granted.includes('INTERNAL_API_SECRET'));
  assert.ok(granted.includes('CODE_REVIEW_CALLBACK_TOKEN_SECRET'));
});

void test('local Benchmark keeps the shared Gateway case-inference credential', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(
    config.vars?.BENCHMARK_CASE_GATEWAY_AUTH,
    undefined,
    'the dropped legacy switch leaves paid case inference on the shared capability secret'
  );
});

void test('local Benchmark mints its bot tokens at UTS', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(
    config.vars?.BENCHMARK_BOT_TOKEN_SOURCE,
    undefined,
    'there is no Web-mint selector left to pin'
  );
  assert.equal(config.vars?.KILO_CLI_API_URL, 'http://localhost:3000');
  assert.equal(
    config.vars?.BENCHMARK_UNSPLIT_CLI_TOKEN_ISSUER,
    undefined,
    'the unsplit debug key is retired'
  );
  assert.ok(
    localWorkloads['auto-routing-benchmark']?.scopes.includes('uts:bot-token.mint'),
    'the local grant must let every environment mint at UTS'
  );
  const offset = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 7);
  assert.equal(offset.vars?.KILO_CLI_API_URL, 'http://localhost:3007');
});

void test('local Session Ingest accepts both bearer families without a selector', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/session-ingest'), 0);
  assert.equal(
    config.vars?.USER_BEARER_ACCEPT,
    undefined,
    'the removed selector must not come back: every receiver accepts both families'
  );
});

void test('local Session Ingest accepts the Cloud Agent Next binding beside the legacy arm', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/session-ingest'), 0);
  assert.equal(config.vars?.SESSION_INGEST_CALLER_ACCEPT, 'legacy-and-binding');
});

void test('local Cloud Agent Next runs the UTS handle and sandbox-grant path', () => {
  assert.equal(
    localWorkers['cloud-agent-next'],
    undefined,
    'Cloud Agent Next must keep the env-sync path that writes its .dev.vars'
  );
  const example = readFileSync(
    path.join(repoRoot, 'services/cloud-agent-next/.dev.vars.example'),
    'utf8'
  );
  assert.doesNotMatch(
    example,
    /^(?:RUNTIME_HANDLE_ISSUER|SANDBOX_GRANT_ISSUER)=/m,
    'the UTS path stays opt-in until an STS binding and a C5 Gateway receiver exist'
  );
});

void test('local Session Ingest receives the shared NextAuth secret its verifiers read', () => {
  const granted = localWorkloads['session-ingest']?.secrets ?? [];
  assert.ok(granted.includes('NEXTAUTH_SECRET'));
  assert.ok(granted.includes('INTERNAL_API_SECRET'));
});

void test('local Git token service keeps both assertion arms on every broker route', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/git-token-service'), 0);
  // The unified internal-credential acceptance governs every broker route: locally the
  // Web-signed legacy assertion and the STS proof are both admitted.
  assert.equal(config.vars?.INTERNAL_CREDENTIAL_ACCEPT, 'legacy-and-sts');
  assert.equal(typeof config.vars?.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS, 'string');
  // Without the feed binding the renderer strips `UTS_FEED` and local UTS credential reads
  // fail with `server_misconfigured`.
  assert.ok(
    config.services?.some(binding => binding.binding === 'UTS_FEED'),
    'local Git token service must keep its UTS_FEED binding'
  );
});

void test('local Git token service forwards personal dev GitHub App identity vars from local env', () => {
  const config = renderLocalWorker(
    path.join(repoRoot, 'services/git-token-service'),
    0,
    'git-token-service',
    {
      fileVars: {
        GITHUB_APP_ID: '9999999',
        GITHUB_APP_CLIENT_ID: 'Iv23test',
        GITHUB_APP_SLUG: 'my-dev-app',
        GITHUB_APP_BOT_USER_ID: '123456789',
        GITHUB_LITE_APP_ID: '',
      },
      env: {},
    }
  );

  assert.equal(config.vars?.GITHUB_APP_ID, '9999999');
  assert.equal(config.vars?.GITHUB_APP_CLIENT_ID, 'Iv23test');
  assert.equal(config.vars?.GITHUB_APP_SLUG, 'my-dev-app');
  assert.equal(config.vars?.GITHUB_APP_BOT_USER_ID, '123456789');
  assert.equal(config.vars?.GITHUB_LITE_APP_ID, undefined);
});

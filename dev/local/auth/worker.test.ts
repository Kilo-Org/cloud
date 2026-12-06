import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { renderLocalWorker } from './worker.js';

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

void test('local Benchmark keeps the shared Gateway case-inference credential', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(
    config.vars?.BENCHMARK_CASE_GATEWAY_AUTH,
    undefined,
    'the dropped legacy switch leaves paid case inference on the shared capability secret'
  );
});

void test('local Benchmark mints its bot token at UTS, matching its local grant', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(config.vars?.BENCHMARK_BOT_MINT_SENDER_AUTH, 'sts');
  assert.equal(
    config.vars?.BENCHMARK_BOT_TOKEN_SOURCE,
    'uts',
    'the local grant advertises uts:bot-token.mint, so the mint runs at UTS'
  );
});

void test('local Benchmark keeps the unsplit debug key on the UTS bot token', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(
    config.vars?.BENCHMARK_UNSPLIT_CLI_TOKEN_ISSUER,
    'uts',
    'the debug CLI key follows the UTS bot token, not the retired Web credential'
  );
});

void test('local Git token service keeps both assertion arms on every broker route', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/git-token-service'), 0);
  assert.equal(config.vars?.INTERNAL_CREDENTIAL_ACCEPT, 'legacy-and-sts');
  for (const acceptVar of [
    'USER_BEARER_ACCEPT',
    'GITHUB_USER_TOKEN_BEARER_ACCEPT',
    'GITLAB_CREDENTIALS_BEARER_ACCEPT',
    'BITBUCKET_WORKSPACE_TOKEN_BEARER_ACCEPT',
    'BITBUCKET_CODE_REVIEW_BEARER_ACCEPT',
  ]) {
    assert.equal(
      config.vars?.[acceptVar],
      'legacy-and-uts',
      `${acceptVar} must admit the Web-signed assertion beside the UTS proof`
    );
  }
  assert.equal(typeof config.vars?.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS, 'string');
});

void test('local Session Ingest accepts the legacy Web and Worker credentials beside UTS', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/session-ingest'), 0);
  assert.equal(
    config.vars?.USER_BEARER_ACCEPT,
    'legacy-and-uts',
    'the local feed must not narrow Session Ingest to UTS-only'
  );
});

void test('local Session Ingest keeps the legacy caller arm while production accepts the binding', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/session-ingest'), 0);
  assert.equal(config.vars?.SESSION_INGEST_CALLER_ACCEPT, 'legacy-only');
});

void test('local Session Ingest receives the shared NextAuth secret its verifiers read', () => {
  const workloads = JSON.parse(
    readFileSync(path.join(repoRoot, 'dev/local/auth/workloads.json'), 'utf8')
  ) as Record<string, { secrets: string[] }>;
  const granted = workloads['session-ingest']?.secrets ?? [];
  assert.ok(granted.includes('NEXTAUTH_SECRET'));
  assert.ok(granted.includes('INTERNAL_API_SECRET'));
});

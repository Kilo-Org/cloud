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

void test('local Benchmark keeps the Web bot-token mint', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(
    config.vars?.BENCHMARK_BOT_TOKEN_SOURCE,
    'legacy',
    'the local STS grant has no uts:bot-token.mint scope'
  );
});

void test('local Benchmark keeps the legacy unsplit debug key', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/auto-routing-benchmark'), 0);
  assert.equal(
    config.vars?.BENCHMARK_UNSPLIT_CLI_TOKEN_ISSUER,
    'legacy',
    'the local STS grant has no UTS mint scopes, so /admin/debug-cli keeps the Web credential'
  );
});

void test('local Session Ingest accepts both bearer families without a selector', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/session-ingest'), 0);
  assert.equal(
    config.vars?.USER_BEARER_ACCEPT,
    undefined,
    'the removed selector must not come back: every receiver accepts both families'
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

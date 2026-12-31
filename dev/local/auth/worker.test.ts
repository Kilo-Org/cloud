import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { localWorkloads } from './local-workloads.js';
import { localFactoryIdentityVars } from './state.js';
import { localWorkers, renderLocalWorker } from './worker.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

void test('identity Postgres uses the session offset unless its port and container are supplied', () => {
  const launch = (env: NodeJS.ProcessEnv) =>
    execFileSync(
      'bash',
      [
        '-c',
        'exec 3>&1; bash() { echo "$UTS_PG_CONTAINER:$UTS_PG_PORT" >&3; exit; }; source "$0"',
        path.join(repoRoot, 'dev/local/auth/identity-db.sh'),
      ],
      { encoding: 'utf8', env }
    ).trim();

  assert.equal(launch({ KILO_PORT_OFFSET: 'auto' }), 'kilo-dev-identity-postgres:55432');
  assert.equal(launch({ KILO_PORT_OFFSET: '100' }), 'kilo-dev-identity-postgres-100:55532');
  assert.equal(
    launch({ KILO_PORT_OFFSET: '100', UTS_PG_PORT: '56000', UTS_PG_CONTAINER: 'isolated' }),
    'isolated:56000'
  );
});

void test('offset origins are not shifted again when they overlap another service base port', () => {
  const uts = renderLocalWorker(path.join(repoRoot, 'services/uts'), 100);
  assert.partialDeepStrictEqual(uts, {
    dev: { port: 8900 },
    vars: { WEBAUTHN_ORIGINS: 'http://localhost:8900' },
  });
  const mcp = renderLocalWorker(path.join(repoRoot, 'services/kilo-mcp'), 100);
  assert.partialDeepStrictEqual(mcp, {
    vars: { UTS_TOKEN_ENDPOINT: 'http://localhost:8900/token' },
  });
  const webhook = renderLocalWorker(path.join(repoRoot, 'services/webhook-agent-ingest'), 1);
  assert.partialDeepStrictEqual(webhook, {
    dev: { port: 8794 },
    vars: {
      KILOCLAW_API_URL: 'http://localhost:8796',
      WEBHOOK_AGENT_URL: 'http://localhost:8794',
      STS_ISSUER: 'http://localhost:8826',
      STS_RESOURCE_ORIGIN: 'http://localhost:8794',
    },
  });
});

void test('local broker uses the same caller key as each generated Worker binding', () => {
  const sts = renderLocalWorker(path.join(repoRoot, 'services/sts'), 0);
  const keys = JSON.parse(String(sts.vars?.STS_BROKER_CALLER_HMAC_KEYS));
  for (const [service, worker] of Object.entries(localWorkers)) {
    if (worker.caller === undefined) continue;
    const config = renderLocalWorker(path.join(repoRoot, 'services', service), 0);
    const key = config.vars?.STS_BROKER_CALLER_HMAC_KEY;
    assert.equal(typeof key, 'string', service);
    assert.equal(keys[worker.caller], key, service);
  }
  assert.notEqual(keys.uts, keys['auto-routing']);
});

void test('local Code Review keeps the legacy Cloud Agent Next sender', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/code-review-infra'), 0);
  assert.equal(
    config.vars?.ENVIRONMENT,
    'development',
    'the local profile must not inherit production and pin the caller to STS'
  );
});

void test('local Code Review receives the shared secrets its verifiers read', () => {
  const granted = localWorkloads['kilo-code-review-worker']?.secrets ?? [];
  assert.ok(granted.includes('INTERNAL_API_SECRET'));
  assert.ok(granted.includes('CODE_REVIEW_CALLBACK_TOKEN_SECRET'));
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

void test('local Factory mint, Cloud Agent verification and Web consent use separate workloads', () => {
  assert.deepEqual(localWorkloads.factory?.scopes, ['uts:workflow-token.mint']);
  assert.ok(localWorkloads['cloud-agent-next']?.scopes.includes('uts:workflow-grant.verify'));
  const managers = Object.entries(localWorkloads)
    .filter(([, grants]) => grants.scopes.includes('uts:workflow-grant.factory-manage'))
    .map(([workload]) => workload);
  assert.deepEqual(managers, ['web']);
});

void test('local Security Auto Analysis receives the callback secret its legacy path reads', () => {
  const granted = localWorkloads['security-auto-analysis']?.secrets ?? [];
  assert.ok(granted.includes('NEXTAUTH_SECRET'));
  assert.ok(granted.includes('CALLBACK_TOKEN_SECRET'));
});

void test('local Session Ingest receives the shared NextAuth secret its verifiers read', () => {
  const granted = localWorkloads['session-ingest']?.secrets ?? [];
  assert.ok(granted.includes('NEXTAUTH_SECRET'));
  assert.ok(granted.includes('INTERNAL_API_SECRET'));
});

void test('local Factory inventory needs explicit registration and never receives approval credentials', () => {
  const web = 'http://localhost:3400';
  const settings = {
    FACTORY_WORKFLOW_DEV_HANDOFF_SECRET: 'separate',
    FACTORY_CLOUD_PORT: '9788',
    KILO_DEV_ORIGIN: web,
  };
  assert.deepEqual(localFactoryIdentityVars(settings, {}), {});
  assert.throws(() => localFactoryIdentityVars({}, { FACTORY_IDENTITY_DEV_SECRET: 'identity' }));
  assert.throws(() =>
    localFactoryIdentityVars(settings, {
      FACTORY_IDENTITY_DEV_SECRET: 'identity',
      APP_URL_OVERRIDE: 'http://localhost:3000',
    })
  );
  assert.deepEqual(
    localFactoryIdentityVars(settings, {
      FACTORY_IDENTITY_DEV_SECRET: 'identity',
      FACTORY_GITHUB_DEV_ORIGIN: 'http://127.0.0.1:4790',
    }),
    {
      KILO_DEV_ORIGIN: web,
      FACTORY_CLOUD_PORT: '9788',
      FACTORY_IDENTITY_DEV_SECRET: 'identity',
      FACTORY_GITHUB_DEV_ORIGIN: 'http://127.0.0.1:4790',
    }
  );
});

void test('local Git token service excludes production AWS federation', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/git-token-service'), 0);
  assert.equal(Object.hasOwn(config, 'federated_credentials'), false);
});

void test('local Git token service configures both assertion verifiers', () => {
  const config = renderLocalWorker(path.join(repoRoot, 'services/git-token-service'), 0);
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

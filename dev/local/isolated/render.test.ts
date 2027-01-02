import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { ISOLATED_BASE_PORTS, type IsolatedEnvironmentPlan } from './plan';
import {
  buildInstanceEnv,
  buildToolEnv,
  renderCloudAgentNextConfig,
  rewriteLoopbackPorts,
} from './render';

const portOffset = 200;
const ports = Object.fromEntries(
  Object.entries(ISOLATED_BASE_PORTS).map(([name, port]) => [name, port + portOffset])
);
const plan = {
  worktreeRoot: resolve(import.meta.dirname, '../../..'),
  portOffset,
  ports,
  origins: Object.fromEntries(
    Object.entries(ports).map(([name, port]) => [name, `http://localhost:${port}`])
  ),
  names: { database: 'local_test', containers: { identityDb: 'local-identity' } },
  secrets: {
    nextauthSecret: 'local-nextauth',
    internalApiSecret: 'local-api',
    callbackTokenSecret: 'local-callback',
    brokerKeySecret: 'local-broker',
    ownershipToken: 'local-owner',
  },
} as IsolatedEnvironmentPlan;
const mocks = {
  origins: {
    mailgun: 'http://localhost:10100',
    turnstile: 'http://localhost:10101',
    stytch: 'https://localhost:10102',
    stripe: 'http://localhost:10103',
  },
};

void test('isolated children inherit tooling but not parent credentials or deployment flags', t => {
  const tools = {
    PATH: '/local/bin',
    HOME: '/local/home',
    PNPM_HOME: '/local/pnpm',
    DOCKER_HOST: 'unix:///local/docker.sock',
    DOCKER_CONTEXT: 'local',
    KILO_TURBOPACK_MEMORY_EVICTION: 'full',
    KILO_DOCKER_CGROUP: '/local/cgroup',
    KILO_STARTUP_REAL_DOCKER: '/usr/bin/docker',
    WRANGLER_DOCKER_BIN: '/local/bin/sandbox-docker.cjs',
    WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: '1',
  };
  const excluded = [
    'VERCEL',
    'VERCEL_ENV',
    'VERCEL_TARGET_ENV',
    'IS_IN_AUTOMATED_TEST',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_LITE_APP_PRIVATE_KEY',
    'POSTGRES_URL_PRODUCTION',
    'CLOUDFLARE_API_TOKEN',
    'DOCKER_AUTH_CONFIG',
    'NODE_EXTRA_CA_CERTS',
    'NODE_OPTIONS',
    'UNRELATED_SECRET',
  ];
  t.mock.property(process, 'env', {
    ...tools,
    ...Object.fromEntries(excluded.map(key => [key, 'parent'])),
    GOOGLE_CLIENT_SECRET: 'parent',
    R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY: 'parent',
    NEXTAUTH_SECRET: 'parent',
  });

  assert.deepEqual(buildToolEnv(), tools);
  const env = buildInstanceEnv(plan, mocks);
  for (const [key, value] of Object.entries(tools)) assert.equal(env[key], value, key);
  for (const key of excluded) assert.equal(env[key], undefined, key);
  assert.equal(env.GOOGLE_CLIENT_SECRET, '');
  assert.equal(env.R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY, '');
  assert.equal(env.NEXTAUTH_SECRET, plan.secrets.nextauthSecret);
});

void test('web and nested worker defaults offset services outside the isolated startup set', () => {
  const env = buildInstanceEnv(plan, mocks);
  assert.equal(env.CODE_REVIEW_WORKER_URL, 'http://localhost:8989');
  assert.equal(env.AUTO_ROUTING_WORKER_URL, 'http://localhost:9010');
  assert.equal(env.NEXT_PUBLIC_KILO_CHAT_URL, 'http://localhost:9008');
  assert.equal(env.USER_DATA_EXPORT_WORKER_URL, 'http://localhost:9018');
  assert.equal(env.KILOCLAW_INSTANCE_URL_TEMPLATE, 'http://{label}.kiloclaw.localhost:8995');
  const origins = [
    'http://127.0.0.1:8901',
    'ws://host.docker.internal:8815',
    'http://localhost:8816',
    'https://remote.test:8816',
  ];
  assert.deepEqual(rewriteLoopbackPorts({ origins }, plan), {
    origins: [
      'http://127.0.0.1:9101',
      'ws://host.docker.internal:9015',
      'http://localhost:9016',
      'https://remote.test:8816',
    ],
  });
});

void test('isolated Cloud Agent keeps dev bindings without production KMS, AI or account', () => {
  const config = renderCloudAgentNextConfig(plan, {
    RUNTIME_STARTUP_MODE: 'downloaded',
    NATIVE_RUNTIME_IMAGE: 'runtime-free',
    RUNTIME_RELEASE_DESCRIPTOR: 'local-release',
  });
  for (const key of ['federated_credentials', 'ai', 'version_metadata', 'account_id']) {
    assert.equal(Object.hasOwn(config, key), false, key);
  }
  assert.partialDeepStrictEqual(config, {
    name: 'cloud-agent-next-dev',
    r2_buckets: [{ binding: 'RUNTIME_RELEASE_BUCKET', bucket_name: 'cloud-agent-runtime-dev' }],
  });
  assert.equal(
    (config.vars as Record<string, unknown>).WORKER_URL,
    `http://host.docker.internal:${plan.ports.cloudAgentNext}`
  );
});

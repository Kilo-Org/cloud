#!/usr/bin/env node
/**
 * End-to-end test for the Google Setup Docker flow.
 *
 * Requires:
 *   1. Local Postgres running (postgres://postgres:postgres@localhost:5432/postgres)
 *   2. Local STS broker + kiloclaw worker running (pnpm dev:start local-auth kiloclaw → localhost:8795)
 *   3. Kilo Web running locally against the same DB and worker
 *   4. Docker running
 *   5. KILOCLAW_STS_TOKEN set to a scoped STS `web` bearer token (`kiloclaw:platform.web.call`)
 *
 * The test:
 *   1. Creates a temporary user in the DB
 *   2. Provisions a kiloclaw instance for that user
 *   3. Builds the google-setup Docker image
 *   4. Runs it interactively (you complete the OAuth flow in your browser)
 *   5. Verifies googleConnected=true after the container exits
 *   6. Cleans up
 *
 * Usage:
 *   node kiloclaw/e2e/google-setup-e2e.mjs
 */

import { SignJWT } from 'jose';
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadDevVars() {
  const devVarsPath = path.resolve(__dirname, '../.dev.vars');
  const vars = {};
  try {
    const content = fs.readFileSync(devVarsPath, 'utf8');
    for (const line of content.split('\n')) {
      const match = line.match(/^(\w+)="(.*)"/);
      if (match) vars[match[1]] = match[2];
    }
  } catch {
    console.warn('Could not read .dev.vars — using env overrides or defaults');
  }
  return vars;
}

const devVars = loadDevVars();

const WORKER_URL = process.env.WORKER_URL ?? 'http://localhost:8795';
const APP_URL = process.env.KILO_APP_URL ?? 'http://localhost:3000';
const KILOCLAW_STS_TOKEN = process.env.KILOCLAW_STS_TOKEN ?? '';
if (!KILOCLAW_STS_TOKEN) {
  console.error('Error: KILOCLAW_STS_TOKEN must be set to a scoped STS bearer token.');
  process.exit(1);
}
const NEXTAUTH_SECRET =
  process.env.NEXTAUTH_SECRET ?? devVars.NEXTAUTH_SECRET ?? 'dev-secret-change-me';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const USER_ID = `test-google-setup-${Date.now()}`;
const DOCKER_IMAGE = 'kilocode/google-setup';
const DOCKER_CONTEXT = path.resolve(__dirname, '../google-setup');

// We use --network host so the OAuth callback port is reachable
// from the browser. This also means localhost in the container reaches the host,
// so we don't need host.docker.internal.
const DOCKER_WORKER_URL = WORKER_URL;

const cleanupFns = [];

function green(msg) {
  console.log(`\x1b[32m  ✓ ${msg}\x1b[0m`);
}
function red(msg) {
  console.log(`\x1b[31m  ✗ ${msg}\x1b[0m`);
}
function bold(msg) {
  console.log(`\n\x1b[1m${msg}\x1b[0m`);
}

function sql(query) {
  return execSync('psql "$PGURL" -tAc "$PGQUERY"', {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, PGURL: DATABASE_URL, PGQUERY: query },
    shell: '/bin/sh',
  }).trim();
}

async function internalGet(urlPath) {
  const res = await fetch(`${WORKER_URL}${urlPath}`, {
    redirect: 'error',
    headers: { authorization: `Bearer ${KILOCLAW_STS_TOKEN}` },
  });
  return { status: res.status, json: res.ok ? await res.json() : null };
}

async function internalPost(urlPath, body) {
  const res = await fetch(`${WORKER_URL}${urlPath}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${KILOCLAW_STS_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: res.ok ? await res.json() : null };
}

async function internalDelete(urlPath) {
  const res = await fetch(`${WORKER_URL}${urlPath}`, {
    method: 'DELETE',
    redirect: 'error',
    headers: { authorization: `Bearer ${KILOCLAW_STS_TOKEN}` },
  });
  return { status: res.status, json: res.ok ? await res.json() : null };
}

function cleanup() {
  bold('Cleanup');
  for (const fn of cleanupFns) {
    try {
      fn();
    } catch {
      // Best-effort cleanup.
    }
  }
  green('Done');
}

bold('Preflight');

try {
  const health = await fetch(`${WORKER_URL}/health`);
  if (!health.ok) throw new Error(`status ${health.status}`);
  green('Worker reachable at ' + WORKER_URL);
} catch (e) {
  red(`Worker not reachable at ${WORKER_URL}: ${e.message}`);
  console.log('   Is it running? (cd kiloclaw && pnpm start)');
  process.exit(1);
}

try {
  sql('SELECT 1');
  green('DB reachable');
} catch {
  red('DB not reachable at ' + DATABASE_URL);
  process.exit(1);
}

try {
  execSync('docker info', { stdio: 'ignore' });
  green('Docker is running');
} catch {
  red('Docker is not running');
  process.exit(1);
}

bold('Setup');

sql(
  `INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id, api_token_pepper) VALUES ('${USER_ID}', '${USER_ID}@test.local', 'Test User', '', 'cus_test_${USER_ID}', NULL) ON CONFLICT (id) DO NOTHING`
);
cleanupFns.push(() => {
  try {
    sql(`DELETE FROM kilocode_users WHERE id = '${USER_ID}'`);
  } catch {
    // Best-effort cleanup.
  }
});
green('Test user created (id=' + USER_ID + ')');

// Fire off provision — Fly machine creation can be slow or flaky, but we only need
// the DO to exist for credential storage. The machine start may time out on first try.
cleanupFns.push(() => {
  internalPost('/api/platform/destroy', { userId: USER_ID }).catch(() => {});
});

const provisionController = new AbortController();
void fetch(`${WORKER_URL}/api/platform/provision`, {
  method: 'POST',
  redirect: 'error',
  headers: {
    authorization: `Bearer ${KILOCLAW_STS_TOKEN}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({ userId: USER_ID }),
  signal: provisionController.signal,
}).catch(() => {});
green('Provision request fired');

let instanceId = '';
let statusBefore = null;
for (let i = 0; i < 60; i++) {
  if (!instanceId) {
    instanceId = sql(
      `SELECT id FROM kiloclaw_instances WHERE user_id = '${USER_ID}' AND organization_id IS NULL AND destroyed_at IS NULL ORDER BY created_at LIMIT 1`
    );
  }
  if (instanceId) {
    const res = await internalGet(
      `/api/platform/status?userId=${USER_ID}&instanceId=${encodeURIComponent(instanceId)}`
    );
    if (res.status === 200 && res.json?.sandboxId) {
      statusBefore = res.json;
      break;
    }
  }
  await new Promise(r => setTimeout(r, 1000));
}
provisionController.abort();
if (!instanceId || !statusBefore) {
  red('Active registry instance and DO status never became ready after 60s');
  cleanup();
  process.exit(1);
}
green('Instance registry row and DO reachable');

if (statusBefore.googleConnected !== false) {
  red('Expected googleConnected=false before test, got: ' + statusBefore.googleConnected);
  cleanup();
  process.exit(1);
}
green('googleConnected=false (baseline)');

const jwt = await new SignJWT({
  kiloUserId: USER_ID,
  apiTokenPepper: null,
  version: 3,
  env: 'development',
  instanceId,
  tokenPurpose: 'delegated-workload',
  credentialExchange: false,
})
  .setProtectedHeader({ alg: 'HS256' })
  .setAudience('kiloclaw-google-setup')
  .setExpirationTime('30m')
  .setIssuedAt()
  .sign(new TextEncoder().encode(NEXTAUTH_SECRET));
green('JWT generated');

bold('Building Docker image');

try {
  execSync(`docker build -t ${DOCKER_IMAGE} ${DOCKER_CONTEXT}`, { stdio: 'inherit' });
  green('Image built');
} catch {
  red('Docker build failed');
  cleanup();
  process.exit(1);
}

bold('Running Google Setup');
console.log('  Complete the OAuth flow in your browser.');
console.log('  The container will exit when done.\n');

const dockerArgs = [
  'run',
  '--rm',
  '-it',
  '--network',
  'host',
  DOCKER_IMAGE,
  `--token=${jwt}`,
  `--worker-url=${DOCKER_WORKER_URL}`,
  `--app-url=${APP_URL}`,
  `--instance-id=${instanceId}`,
];

const exitCode = await new Promise(resolve => {
  const child = spawn('docker', dockerArgs, { stdio: 'inherit' });
  child.on('close', resolve);
  child.on('error', err => {
    red('Failed to start Docker: ' + err.message);
    resolve(1);
  });
});

if (exitCode !== 0) {
  red(`Docker container exited with code ${exitCode}`);
  cleanup();
  process.exit(1);
}

green('Container exited successfully');

bold('Verification');

const { json: statusAfter } = await internalGet(`/api/platform/status?userId=${USER_ID}`);

if (statusAfter?.googleConnected === true) {
  green('googleConnected=true — Google credentials stored successfully!');
} else {
  red('Expected googleConnected=true, got: ' + statusAfter?.googleConnected);
  cleanup();
  process.exit(1);
}

const { json: debugAfter } = await internalGet(`/api/platform/debug-status?userId=${USER_ID}`);
if (debugAfter?.googleConnected === true) {
  green('debug-status confirms googleConnected=true');
} else {
  red('debug-status shows googleConnected=' + debugAfter?.googleConnected);
}

await internalDelete(`/api/platform/google-credentials?userId=${USER_ID}`);
green('Credentials cleared (clean state)');

cleanup();

bold('Result: All checks passed!');

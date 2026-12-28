import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_EVENT_PREFIX,
} from '../../../../packages/github-egress-client/src/events.ts';
import { STS_ISSUERS } from '../../../../packages/sts-contracts/src/issuers.ts';

const bundlePath =
  process.argv[2] ?? fileURLToPath(new URL('../../dist/server.mjs', import.meta.url));
const expectedProductionIssuer = STS_ISSUERS.production;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (address === null || typeof address === 'string') {
        srv.close(() => reject(new Error('unexpected address')));
        return;
      }
      const { port } = address;
      srv.close(() => resolve(port));
    });
  });
}

function eddsaProbeJwt(payload) {
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  // Valid EdDSA/at+jwt/kid header passes pre-issuer checks in inspectSignedToken; a 32-byte
  // signature fails offline at the 64-byte signature length check (never touching JWKS) ONLY when
  // the issuer itself is accepted.
  const shortSig = Buffer.alloc(32, 1).toString('base64url');
  return `${b64({ alg: 'EdDSA', typ: 'at+jwt', kid: 'kilo-sts-verify' })}.${b64(payload)}.${shortSig}`;
}

function parseJsonLines(chunks) {
  return chunks
    .join('')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

const bundleSource = readFileSync(bundlePath, 'utf8');
assert.ok(
  bundleSource.includes(expectedProductionIssuer),
  `built bundle must embed production STS issuer ${expectedProductionIssuer}`
);
const sha256 = createHash('sha256').update(bundleSource).digest('hex');

const port = await freePort();
const publicUrl = 'https://egress-verify.example.invalid';
const child = spawn(process.execPath, [bundlePath], {
  env: {
    ...process.env,
    GITHUB_EGRESS_PUBLIC_URL: publicUrl,
    GITHUB_EGRESS_PORT: String(port),
    GITHUB_EGRESS_ENVIRONMENTS: 'production',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const stdoutLines = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => stdoutLines.push(chunk));
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', chunk => {
  stderr += chunk;
});

let childClosed = false;
const closePromise = new Promise(resolve => {
  child.once('close', () => {
    childClosed = true;
    resolve();
  });
});

async function stopChildAndDrain() {
  if (childClosed) return;
  child.kill('SIGTERM');
  await closePromise;
}

try {
  // Wait for startup and /healthz == "ok".
  let healthy = false;
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.status === 200 && (await res.text()).trim() === 'ok') {
        healthy = true;
        break;
      }
    } catch {
      // retry until server listens
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(healthy, true, `bundle failed /healthz check (stderr=${stderr})`);

  // 1. Disallowed destination host is refused with 403 before auth.
  const deniedHost = await fetch(`http://127.0.0.1:${port}/verify-caller/not-allowed.example/`, {
    method: 'POST',
  });
  assert.equal(deniedHost.status, 403);

  const orgId = '00000000-0000-0000-0000-000000000001';

  // 2. Missing egress auth returns 401 with RFC 9728 resource_metadata challenge.
  const noAuth = await fetch(`http://127.0.0.1:${port}/verify-caller/api.github.com/repos/o/r`, {
    method: 'POST',
    headers: { 'x-kilo-org': orgId },
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get('kilo-egress-refusal'), 'egress_auth_rejected');
  assert.match(
    noAuth.headers.get('www-authenticate') ?? '',
    new RegExp(`resource_metadata="${publicUrl}/\\.well-known/oauth-protected-resource"`)
  );

  // 3. Retired STS issuer reaches inspectSignedToken's issuer check and is denied with code=issuer.
  const wrongIssuer = await fetch(
    `http://127.0.0.1:${port}/verify-caller/api.github.com/repos/o/r`,
    {
      method: 'POST',
      headers: {
        'x-kilo-org': orgId,
        'kilo-egress-authorization': `Bearer ${eddsaProbeJwt({ iss: 'https://sts.kiloapps.io', sub: 'test' })}`,
      },
    }
  );
  assert.equal(wrongIssuer.status, 401);
  assert.equal(wrongIssuer.headers.get('kilo-egress-refusal'), 'egress_auth_rejected');
  const wrongIssuerReqId = wrongIssuer.headers.get('kilo-egress-request-id');
  assert.ok(wrongIssuerReqId, 'wrong issuer refusal must emit kilo-egress-request-id');

  // 4. Canonical production STS issuer passes the issuer check and fails offline on signature size
  // (code=signature), proving expectedProductionIssuer is actively accepted without any network call.
  const primaryIssuer = await fetch(
    `http://127.0.0.1:${port}/verify-caller/api.github.com/repos/o/r`,
    {
      method: 'POST',
      headers: {
        'x-kilo-org': orgId,
        'kilo-egress-authorization': `Bearer ${eddsaProbeJwt({ iss: expectedProductionIssuer, sub: 'test' })}`,
      },
    }
  );
  assert.equal(primaryIssuer.status, 401);
  assert.equal(primaryIssuer.headers.get('kilo-egress-refusal'), 'egress_auth_rejected');
  const primaryIssuerReqId = primaryIssuer.headers.get('kilo-egress-request-id');
  assert.ok(primaryIssuerReqId, 'primary issuer refusal must emit kilo-egress-request-id');

  // Stop the child and wait for 'close' so stdio pipes drain completely before parsing JSON lines.
  await stopChildAndDrain();

  const events = parseJsonLines(stdoutLines);
  const started = events.find(event => event.event === `${GITHUB_EGRESS_EVENT_PREFIX}started`);
  assert.ok(started, 'bundle must log github_egress_started');
  assert.deepEqual(started.environments, ['production']);

  const wrongIssuerDenied = events.find(
    event =>
      event.event === GITHUB_EGRESS_DENIED_EVENT && event.egress_request_id === wrongIssuerReqId
  );
  assert.equal(
    wrongIssuerDenied?.code,
    'issuer',
    `retired issuer must be rejected at the issuer check (got ${JSON.stringify(wrongIssuerDenied)})`
  );

  const primaryIssuerDenied = events.find(
    event =>
      event.event === GITHUB_EGRESS_DENIED_EVENT && event.egress_request_id === primaryIssuerReqId
  );
  assert.equal(
    primaryIssuerDenied?.code,
    'signature',
    `canonical issuer ${expectedProductionIssuer} must pass issuer check and fail offline on signature size (got ${JSON.stringify(primaryIssuerDenied)})`
  );
  console.log(
    JSON.stringify({ verified: true, bundlePath, sha256, issuer: expectedProductionIssuer })
  );
} finally {
  await stopChildAndDrain();
}

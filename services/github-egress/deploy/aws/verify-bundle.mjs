import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const bundlePath =
  process.argv[2] ?? fileURLToPath(new URL('../../dist/server.mjs', import.meta.url));
const expectedProductionIssuer = 'https://sts.kilo-sts.dev';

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

function unsignedJwt(payload) {
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.signature`;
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

  // 3. Retired/wrong STS issuer is rejected locally with 401 (no network call).
  const wrongIssuer = await fetch(
    `http://127.0.0.1:${port}/verify-caller/api.github.com/repos/o/r`,
    {
      method: 'POST',
      headers: {
        'x-kilo-org': orgId,
        'kilo-egress-authorization': `Bearer ${unsignedJwt({ iss: 'https://sts.kiloapps.io', sub: 'test' })}`,
      },
    }
  );
  assert.equal(wrongIssuer.status, 401);
  assert.equal(wrongIssuer.headers.get('kilo-egress-refusal'), 'egress_auth_rejected');

  const combinedStdout = stdoutLines.join('');
  assert.match(combinedStdout, /"event":"github_egress_started"/);
  assert.match(combinedStdout, /"environments":\["production"\]/);
  console.log(
    JSON.stringify({ verified: true, bundlePath, sha256, issuer: expectedProductionIssuer })
  );
} finally {
  child.kill('SIGTERM');
  await new Promise(resolve => child.once('exit', resolve));
}

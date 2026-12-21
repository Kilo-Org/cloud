import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { RequestListener } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { after, before, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createDevelopmentSandboxClient } from '../src/development.js';
import type { SandboxPreflightInput } from '../src/index.js';
import { sandbox } from './http.js';

const serviceName = 'cloud-agent-next-sandbox-v1.development.kilo.invalid';
const organizationId = '00000000-0000-4000-8000-000000000001';
const token = 'synthetic-workflow-use-token';
const repository = { platform: 'github', fullName: 'example/source', branch: 'main' } as const;
const body = {
  repositoryPolicy: 'isolated-read-only',
  provider: 'kilo-managed',
  repositories: [repository],
} satisfies SandboxPreflightInput;
const readiness = {
  repositoryPolicy: body.repositoryPolicy,
  provider: body.provider,
  organizationId,
  repository: repository.fullName,
  model: 'anthropic/claude-sonnet-4.6',
};

type TlsIdentity = { key: Buffer; cert: string };
let directory: string;
let intended: TlsIdentity;
let replacement: TlsIdentity;
let wrongEnvironment: TlsIdentity;
let wrongService: TlsIdentity;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sandbox-dev-tls-'));
  async function identity(label: string, dnsName: string): Promise<TlsIdentity> {
    const cert = join(directory, `${label}.pem`);
    const key = join(directory, `${label}.key`);
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-days',
        '1',
        '-subj',
        `/CN=${dnsName}`,
        '-addext',
        `subjectAltName=DNS:${dnsName}`,
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'extendedKeyUsage=serverAuth',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' }
    );
    return { cert: await readFile(cert, 'utf8'), key: await readFile(key) };
  }
  intended = await identity('sandbox', serviceName);
  replacement = await identity('replacement', serviceName);
  wrongEnvironment = await identity('hosted', serviceName.replace('development', 'production'));
  wrongService = await identity(
    'other-service',
    serviceName.replace('sandbox-v1', 'other-service')
  );
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function listen(t: TestContext, tls: TlsIdentity, handle: RequestListener, port = 0) {
  const server = createServer(tls, handle);
  t.after(() => close());
  async function close() {
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
  }
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { port: address.port, close };
}

function connect(port: number, options: { organizationId?: string; certificate?: string } = {}) {
  return createDevelopmentSandboxClient({
    port,
    certificate: intended.cert,
    organizationId,
    token,
    ...options,
  });
}

void test('a separate development controller preflights and sends a synthetic create over authenticated TLS', async t => {
  const received: unknown[] = [];
  const server = await listen(t, intended, async (req, res) => {
    received.push({
      method: req.method,
      path: req.url,
      authorization: req.headers.authorization,
      organizationId: req.headers['x-kilocode-organizationid'],
      idempotencyKey: req.headers['idempotency-key'],
      body: JSON.parse(await text(req)),
    });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/sandboxes/preflight') res.end(JSON.stringify(readiness));
    else {
      res.statusCode = 201;
      res.end(JSON.stringify({ ...sandbox, persistence: 'ephemeral' }));
    }
  });

  await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { createDevelopmentSandboxClient } from '@kilocode/sandbox/development';
    const client = createDevelopmentSandboxClient({
      port: ${server.port},
      certificate: readFileSync(${JSON.stringify(join(directory, 'sandbox.pem'))}, 'utf8'),
      organizationId: ${JSON.stringify(organizationId)},
      token: async () => ${JSON.stringify(token)},
    });
    const body = ${JSON.stringify(body)};
    assert.deepEqual(await client.sandboxes.preflight(body), ${JSON.stringify(readiness)});
    const created = await client.sandboxes.create(body, { idempotencyKey: 'synthetic-create' });
    assert.equal(created.info.id, ${JSON.stringify(sandbox.id)});
  `,
    ],
    { timeout: 10_000 }
  );

  const request = { method: 'POST', authorization: `Bearer ${token}`, organizationId, body };
  assert.deepEqual(received, [
    { ...request, path: '/v1/sandboxes/preflight', idempotencyKey: undefined },
    { ...request, path: '/v1/sandboxes', idempotencyKey: 'synthetic-create' },
  ]);
});

void test('a listener that replaces the preflight service at the same port receives no HTTP request', async t => {
  const authentic = await listen(t, intended, (_req, res) => res.end(JSON.stringify(readiness)));
  const client = connect(authentic.port);
  assert.deepEqual(await client.sandboxes.preflight(body), readiness);
  await authentic.close();

  let received = 0;
  await listen(
    t,
    replacement,
    (_req, res) => {
      received++;
      res.end(JSON.stringify(sandbox));
    },
    authentic.port
  );
  await assert.rejects(client.sandboxes.create(body), { code: 'network_error' });
  assert.equal(received, 0);
});

void test('wrong-environment and unavailable identity verification fail closed', async t => {
  let received = 0;
  const hosted = await listen(t, wrongEnvironment, (_req, res) => {
    received++;
    res.end(JSON.stringify(readiness));
  });
  assert.throws(
    () => connect(hosted.port, { certificate: wrongEnvironment.cert }),
    /development certificate/
  );
  assert.throws(() => connect(hosted.port, { certificate: '' }));
  await assert.rejects(connect(hosted.port).sandboxes.preflight(body), { code: 'network_error' });
  await hosted.close();
  await assert.rejects(connect(hosted.port).sandboxes.preflight(body), { code: 'network_error' });
  assert.equal(received, 0);
});

void test('a different service in the same development environment receives no HTTP request', async t => {
  let received = 0;
  const server = await listen(t, wrongService, (_req, res) => {
    received++;
    res.end(JSON.stringify(readiness));
  });
  assert.throws(
    () => connect(server.port, { certificate: wrongService.cert }),
    /development certificate/
  );
  await assert.rejects(connect(server.port).sandboxes.preflight(body), { code: 'network_error' });
  assert.equal(received, 0);
});

void test('redirects never receive the bearer, even at another listener presenting the same certificate', async t => {
  let redirected = 0;
  const fallback = await listen(t, intended, (_req, res) => {
    redirected++;
    res.end(JSON.stringify(sandbox));
  });
  const received: string[] = [];
  const server = await listen(t, intended, (req, res) => {
    received.push(req.url ?? '');
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const location =
      req.url === '/v1/sandboxes/preflight'
        ? '/v1/sandboxes'
        : `https://127.0.0.1:${fallback.port}/v1/sandboxes`;
    res.writeHead(307, { location }).end();
  });
  const client = connect(server.port);
  await assert.rejects(client.sandboxes.preflight(body), { status: 307 });
  assert.deepEqual(received, ['/v1/sandboxes/preflight']);
  await assert.rejects(client.sandboxes.create(body), { status: 307 });
  assert.deepEqual(received, ['/v1/sandboxes/preflight', '/v1/sandboxes']);
  assert.equal(redirected, 0);
});

void test('propagates synthetic organization, repository and grant verification refusals over the authenticated connection', async t => {
  const server = await listen(t, intended, async (req, res) => {
    assert.equal(req.url, '/v1/sandboxes/preflight');
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const submitted = JSON.parse(await text(req));
    const [status, code] =
      req.headers['x-kilocode-organizationid'] !== organizationId
        ? [403, 'org_mismatch']
        : submitted.repositories[0].fullName !== readiness.repository
          ? [403, 'repository_not_authorized']
          : [503, 'organization_policy_unavailable'];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          kind: status === 403 ? 'Forbidden' : 'Unavailable',
          code,
          message: code,
          retryable: status === 503,
          details: null,
        },
      })
    );
  });
  await assert.rejects(
    connect(server.port, {
      organizationId: '00000000-0000-4000-8000-000000000002',
    }).sandboxes.preflight(body),
    {
      status: 403,
      code: 'org_mismatch',
    }
  );
  const client = connect(server.port);
  await assert.rejects(
    client.sandboxes.preflight({
      ...body,
      repositories: [{ ...repository, fullName: 'example/other' }],
    }),
    {
      status: 403,
      code: 'repository_not_authorized',
    }
  );
  await assert.rejects(client.sandboxes.preflight(body), {
    status: 503,
    code: 'organization_policy_unavailable',
    retryable: true,
  });
});

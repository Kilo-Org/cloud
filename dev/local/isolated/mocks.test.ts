import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { assertDisjointPorts, verifyInstanceTeardown } from './acceptance';
import { startBoundaryMocks, type BoundaryMocks } from './mocks';
import type { OwnershipRecord } from './plan';

const mockInput = {
  ports: { mailgun: 0, turnstile: 0, stytch: 0, stripe: 0 },
  apiToken: 'mock-token',
  stripeWebhookSecret: 'mock-webhook-secret',
};

void test('direct acceptance invocation requires a runtime bundle', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, 'acceptance.ts')],
    {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 15_000,
    }
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /KILO_ACCEPTANCE_BUNDLE must point at a verified local runtime bundle/
  );
});

async function mocksFor(t: TestContext): Promise<BoundaryMocks> {
  const mocks = await startBoundaryMocks(mockInput);
  t.after(mocks.close);
  return mocks;
}

async function post(url: string, body: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(5000),
  });
  await response.json();
  return response.status;
}

void test(
  'mail waits expire without delivery and do not interfere with other recipients',
  { timeout: 5000 },
  async t => {
    const { mail, origins } = await mocksFor(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const timeout = assert.rejects(
      mail.waitForCode('missing@example.test', 20),
      /Timed out waiting/
    );
    const delivery = mail.waitForCode('user@example.test', 30);
    t.mock.timers.tick(20);
    await timeout;

    const send = (to: string, text: string) =>
      post(`${origins.mailgun}/messages`, JSON.stringify({ to, text }));
    assert.equal(await send('missing@example.test', 'Late code 123456'), 200);
    assert.equal(await send('user@example.test', 'Your code: 654321'), 200);
    assert.equal(await delivery, '654321');
    t.mock.timers.tick(10);
    assert.equal(await mail.waitForCode('missing@example.test'), '123456');
  }
);

void test(
  'closing rejects pending mail waits and disconnects incomplete requests',
  { timeout: 5000 },
  async t => {
    const mocks = await mocksFor(t);
    const socket = connect(Number(new URL(mocks.origins.turnstile).port), '127.0.0.1');
    t.after(() => {
      socket.destroy();
    });
    socket.write(
      'POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n'
    );
    const [headers] = await once(socket, 'data');
    assert.match(headers.toString(), /100 Continue/);
    const disconnected = once(socket, 'close');
    const waiting = assert.rejects(
      mocks.mail.waitForCode('waiting@example.test'),
      /Mail mock closed/
    );
    await mocks.close();
    await Promise.all([disconnected, waiting]);
    await assert.rejects(mocks.mail.waitForCode('late@example.test'), /Mail mock closed/);
  }
);

void test('a bind failure on the last mock releases every earlier port before rejecting', async t => {
  const initial = await mocksFor(t);
  const port = (name: keyof BoundaryMocks['origins']) =>
    Number(new URL(initial.origins[name]).port);
  const ports = {
    mailgun: port('mailgun'),
    turnstile: port('turnstile'),
    stytch: port('stytch'),
    stripe: 0,
  };
  await initial.close();
  await assert.rejects(
    startBoundaryMocks({ ...mockInput, ports: { ...ports, stripe: ports.mailgun } }),
    { code: 'EADDRINUSE' }
  );
  const rebound = await startBoundaryMocks({ ...mockInput, ports });
  t.after(rebound.close);
  assert.equal(await post(`${rebound.origins.mailgun}/messages`, '{}'), 200);
});

void test('all mock handlers reject malformed, non-object and oversized JSON and remain usable', async t => {
  const { origins, mail, stripe } = await mocksFor(t);
  const oversized = JSON.stringify({ text: '\u00e9'.repeat(512 * 1024) });
  for (const url of [
    `${origins.mailgun}/messages`,
    `${origins.turnstile}/turnstile/v0/siteverify`,
    `${origins.stytch}/v1/fingerprint/lookup`,
    `${origins.stripe}/v1/checkout/sessions`,
  ]) {
    assert.equal(await post(url, '{'), 400, url);
    assert.equal(await post(url, 'null'), 400, url);
    assert.equal(await post(url, oversized), 413, url);
    assert.equal(await post(url, '{}'), 200, url);
  }
  assert.equal(await post(`${origins.mailgun}/messages`, '{"to":42}'), 400);
  assert.equal(mail.messages.length, 1);
  assert.equal(stripe.sessions.length, 1);
});

void test(
  'the size limit rejects a chunked upload before the sender finishes',
  { timeout: 5000 },
  async t => {
    const { origins } = await mocksFor(t);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const upload = request(`${origins.mailgun}/messages`, { method: 'POST' }, resolve);
      t.after(() => {
        upload.destroy();
      });
      upload.on('error', reject);
      upload.write(Buffer.alloc(1024 * 1024));
      upload.write('x');
    });
    response.resume();
    assert.equal(response.statusCode, 413);
  }
);

void test('acceptance detects collisions between differently named services', () => {
  const first = { web: 3200, stripe: 10103 };
  assert.throws(() => assertDisjointPorts(first, { web: 3300, uts: 10103 }), /overlap.*10103/);
  assert.deepEqual(assertDisjointPorts(first, { web: 3300, uts: 9100 }), []);
});

async function acceptanceFixture(t: TestContext, afterStatus = 401) {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'isolated-acceptance-'));
  t.after(() => rm(worktreeRoot, { recursive: true, force: true }));
  const events: string[] = [];
  async function instance(label: string, portOffset: number) {
    const instanceId = `iso-${label}`;
    const root = join(worktreeRoot, '.wrangler', 'isolated', instanceId);
    const composeProject = `kilo-${instanceId}`;
    const ownerToken = label.repeat(32);
    const ownership: OwnershipRecord = {
      version: 1,
      instanceId,
      root,
      portOffset,
      composeProject,
      database: `cloud_${label}`,
      ownerToken,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'ownership.json'), JSON.stringify(ownership), { mode: 0o600 });
    return {
      plan: {
        instanceId,
        worktreeRoot,
        root,
        origins: { web: `http://localhost:${3000 + portOffset}` },
        names: { composeProject, containers: { identityDb: `${composeProject}-uts-postgres` } },
        secrets: { ownershipToken: ownerToken },
      },
      async stop() {
        events.push(`stop ${label}`);
        await rm(root, { recursive: true, force: true });
      },
    };
  }
  const first = await instance('a', 200);
  const second = await instance('b', 300);
  const responses: Response[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, `${second.plan.origins.web}/api/profile`);
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
    events.push('profile');
    const response = new Response('profile', { status: responses.length ? afterStatus : 401 });
    responses.push(response);
    return response;
  });
  return { first, second, events, responses };
}

void test('acceptance checks live ownership and probes the survivor between two idempotent teardowns', async t => {
  const { first, second, events, responses } = await acceptanceFixture(t);
  const evidence = await verifyInstanceTeardown(first, second, () => []);
  assert.deepEqual(events, ['profile', 'stop a', 'stop a', 'profile', 'stop b', 'stop b']);
  assert.ok(responses.every(response => response.bodyUsed));
  assert.equal(evidence.ownership.wrongOwnerRefused, true);
  assert.equal(evidence.otherInstanceAfterFirstStop.webStatus, 401);
});

void test('acceptance cannot count an accepted token or missing record as wrong-owner refusal', async t => {
  const { first, second, events } = await acceptanceFixture(t);
  second.plan.secrets.ownershipToken = first.plan.secrets.ownershipToken;
  await assert.rejects(
    verifyInstanceTeardown(first, second, () => []),
    /must reject/
  );
  await rm(join(first.plan.root, 'ownership.json'));
  await assert.rejects(
    verifyInstanceTeardown(first, second, () => []),
    /ownership record is missing/
  );
  assert.deepEqual(events, []);
});

void test('acceptance fails and releases the response when the surviving instance returns 500', async t => {
  const { first, second, responses } = await acceptanceFixture(t, 500);
  await assert.rejects(
    verifyInstanceTeardown(first, second, () => []),
    /401 after first teardown, got 500/
  );
  assert.ok(responses[1]?.bodyUsed);
});

for (const label of ['first', 'second'] as const) {
  void test(`acceptance rejects a leftover ${label} identity container`, async t => {
    const instances = await acceptanceFixture(t);
    const { first, second } = instances;
    const { instanceId, names } = instances[label].plan;
    const identity = names.containers.identityDb;
    await assert.rejects(
      verifyInstanceTeardown(first, second, filter =>
        filter === `name=${identity}` ? [identity] : []
      ),
      new RegExp(`${instanceId} left owned resources`)
    );
  });
}

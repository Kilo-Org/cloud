import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ISOLATED_BASE_PORTS,
  assertLoopbackOrigin,
  assertOwnsRoot,
  offsetsCollide,
  offsetCollidesWithBasePorts,
  planIsolatedEnvironment,
  readConnectionDescriptor,
  readVerifiedBundleIdentity,
  releasePortOffsetLease,
  writeConnectionDescriptor,
  writeIsolatedPlanFiles,
} from './plan';
import {
  buildComposeEnv,
  buildInstanceEnv,
  buildUtsVarOverrides,
  nextDistDir,
  renderCloudAgentNextConfig,
  rewriteLoopbackPorts,
} from './render';
import { startBoundaryMocks } from './mocks';

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    format: 1,
    lane: 'local',
    sandboxRevision: 'isolated-test-1',
    releases: [
      {
        harness: 'kilo',
        descriptorSha256: 'a'.repeat(64),
        cliVersion: '1.2.3',
        observedCliVersion: '1.2.3',
        wrapperVersion: '4.5.6',
        wrapperSdkVersion: '7.8.9',
        protocol: 'v1',
        artifacts: [
          { role: 'cli', sha256: 'b'.repeat(64), transferBytes: 100 },
          { role: 'control', sha256: 'c'.repeat(64), transferBytes: 200 },
        ],
      },
    ],
    ...overrides,
  };
}

async function tempBundle(root: string, name = 'bundle'): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest()));
  return dir;
}

async function freePorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  const servers = await Promise.all(
    Array.from({ length: count }, () => {
      return new Promise<{ server: ReturnType<typeof createServer>; port: number }>(resolve => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          if (address === null || typeof address === 'string') throw new Error('no port');
          resolve({ server, port: address.port });
        });
      });
    })
  );
  for (const entry of servers) ports.push(entry.port);
  await Promise.all(
    servers.map(entry => new Promise<void>(done => entry.server.close(() => done())))
  );
  return ports;
}

test('offset collision checks and loopback origin validation', () => {
  assert.equal(offsetCollidesWithBasePorts(10), true);
  assert.equal(offsetCollidesWithBasePorts(100), true);
  assert.equal(offsetCollidesWithBasePorts(200), false);
  assert.equal(offsetsCollide(100, 200), true);
  assert.equal(offsetsCollide(300, 310), true);
  assert.equal(offsetsCollide(300, 300), false);
  assert.equal(offsetCollidesWithBasePorts(0), false);

  assert.equal(assertLoopbackOrigin('http://localhost:3000', 'web'), 'http://localhost:3000');
  assert.equal(assertLoopbackOrigin('https://127.0.0.1:4443', 'stytch'), 'https://127.0.0.1:4443');
  for (const invalid of [
    'https://kilo.ai',
    'http://192.168.1.2:3000',
    'http://user:pass@localhost:3000',
    'http://localhost.evil.test:3000',
    'ftp://localhost:3000',
  ]) {
    assert.throws(() => assertLoopbackOrigin(invalid, 'origin'), /loopback http\(s\) origin/);
  }
});

test('bundle identity accepts a verified local manifest and rejects corrupt inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-plan-'));
  try {
    const dir = await tempBundle(root);
    const identity = await readVerifiedBundleIdentity(dir);
    assert.equal(identity.sandboxRevision, 'isolated-test-1');
    assert.equal(identity.expectedSandboxVersions.kiloCliVersion, '1.2.3');
    assert.deepEqual(
      identity.releases[0]?.artifacts.map(artifact => artifact.role),
      ['cli', 'control']
    );

    await assert.rejects(
      readVerifiedBundleIdentity(join(root, 'missing')),
      /Invalid local runtime bundle/
    );
    const badLane = join(root, 'bad-lane');
    await mkdir(badLane, { recursive: true });
    await writeFile(
      join(badLane, 'manifest.json'),
      JSON.stringify(manifest({ lane: 'production' }))
    );
    await assert.rejects(readVerifiedBundleIdentity(badLane), /Invalid local runtime bundle/);
    const malformed = join(root, 'malformed');
    await mkdir(malformed, { recursive: true });
    await writeFile(join(malformed, 'manifest.json'), '{not json');
    await assert.rejects(readVerifiedBundleIdentity(malformed), /Invalid local runtime bundle/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('two concurrent plans from one bundle get distinct roots, ports, names and secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-instances-'));
  try {
    const bundleDir = await tempBundle(root);
    const worktreeRoot = join(root, 'worktree');
    await mkdir(worktreeRoot, { recursive: true });
    const planA = await planIsolatedEnvironment({
      worktreeRoot,
      root: join(root, 'a'),
      label: 'isolated test',
      bundleDir,
    });
    const planB = await planIsolatedEnvironment({
      worktreeRoot,
      root: join(root, 'b'),
      label: 'isolated test',
      bundleDir,
    });
    try {
      assert.notEqual(planA.instanceId, planB.instanceId);
      assert.notEqual(planA.portOffset, planB.portOffset);
      assert.notEqual(planA.origins.web, planB.origins.web);
      assert.notEqual(planA.origins.uts, planB.origins.uts);
      assert.notEqual(planA.names.composeProject, planB.names.composeProject);
      assert.notEqual(planA.names.database, planB.names.database);
      assert.notEqual(planA.secrets.nextauthSecret, planB.secrets.nextauthSecret);
      assert.notEqual(planA.secrets.ownershipToken, planB.secrets.ownershipToken);
      assert.equal(
        Object.keys(planA.ports).some(key => planB.ports[key] === planA.ports[key]),
        false
      );
      assert.equal(planA.bundle.sandboxRevision, 'isolated-test-1');
      assert.ok(planA.deviations.includes('loopback-endpoints-only'));

      writeIsolatedPlanFiles(planA);
      writeConnectionDescriptor(planA);
      const descriptor = readConnectionDescriptor(planA.descriptorPath);
      assert.equal(descriptor.instanceId, planA.instanceId);
      assert.equal(descriptor.bundle.sandboxRevision, 'isolated-test-1');
      assert.equal((await stat(planA.ownershipPath)).mode & 0o777, 0o600);
      assert.equal((await stat(planA.secretsPath)).mode & 0o777, 0o600);
      assert.equal(
        (await readFile(planA.descriptorPath, 'utf8')).includes(planA.secrets.nextauthSecret),
        false
      );
      assertOwnsRoot({
        root: planA.root,
        instanceId: planA.instanceId,
        ownerToken: planA.secrets.ownershipToken,
      });
      assert.throws(
        () =>
          assertOwnsRoot({
            root: planA.root,
            instanceId: planA.instanceId,
            ownerToken: 'wrong'.repeat(8),
          }),
        /ownership verification failed/
      );
      assert.throws(
        () =>
          assertOwnsRoot({
            root: planB.root,
            instanceId: planA.instanceId,
            ownerToken: planA.secrets.ownershipToken,
          }),
        /ownership record is missing/
      );
      await assert.rejects(
        planIsolatedEnvironment({
          worktreeRoot,
          root: join(root, 'c'),
          bundleDir,
          portOffset: planA.portOffset,
        }),
        /No collision-free local port offset/
      );
    } finally {
      releasePortOffsetLease(planA);
      releasePortOffsetLease(planB);
      releasePortOffsetLease(planA);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('connection descriptors reject non-loopback origins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-descriptor-'));
  try {
    const bundleDir = await tempBundle(root);
    const plan = await planIsolatedEnvironment({
      worktreeRoot: root,
      root: join(root, 'instance'),
      bundleDir,
    });
    releasePortOffsetLease(plan);
    writeIsolatedPlanFiles(plan);
    writeConnectionDescriptor(plan);
    const raw = JSON.parse(await readFile(plan.descriptorPath, 'utf8')) as {
      origins: Record<string, string>;
    };
    raw.origins.web = 'https://kilo.ai';
    await writeFile(plan.descriptorPath, JSON.stringify(raw));
    assert.throws(() => readConnectionDescriptor(plan.descriptorPath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('instance env, compose env and cloud-agent config are offset and isolated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-render-'));
  try {
    const bundleDir = await tempBundle(root);
    const plan = await planIsolatedEnvironment({
      worktreeRoot: process.cwd(),
      root: join(root, 'instance'),
      bundleDir,
    });
    try {
      const mocks = {
        origins: {
          mailgun: `http://localhost:${plan.ports.mailgun}`,
          turnstile: `http://localhost:${plan.ports.turnstile}`,
          stytch: `https://localhost:${plan.ports.stytch}`,
          stripe: `http://localhost:${plan.ports.stripe}`,
        },
      };
      const env = buildInstanceEnv(plan, mocks);
      assert.equal(env.KILO_PORT_OFFSET, String(plan.portOffset));
      assert.equal(env.KILO_DEV_AUTH_DIR, plan.authDir);
      assert.equal(env.KILO_DEV_BROKER_KEY_SECRET, plan.secrets.brokerKeySecret);
      assert.equal(env.NEXTAUTH_SECRET, plan.secrets.nextauthSecret);
      assert.equal(env.APP_URL_OVERRIDE, plan.origins.web);
      assert.equal(env.AI_GATEWAY_URL, plan.origins.aiGateway);
      assert.equal(env.STS_URL, plan.origins.sts);
      assert.equal(env.POSTGRES_URL!.includes(plan.names.database), true);
      assert.equal(env.VERCEL, undefined);
      const utsVars = buildUtsVarOverrides(mocks);
      assert.equal(JSON.parse(utsVars.SIGNIN_DEV_ENDPOINTS!).mail.mailgun, mocks.origins.mailgun);
      assert.equal(
        JSON.parse(utsVars.SIGNIN_DEV_ENDPOINTS!).mail.turnstile,
        `${mocks.origins.turnstile}/turnstile/v0/siteverify`
      );

      assert.equal(buildComposeEnv(plan).COMPOSE_PROJECT_NAME, plan.names.composeProject);
      assert.equal(buildComposeEnv(plan).KILO_POSTGRES_DB, plan.names.database);
      assert.equal(
        rewriteLoopbackPorts('http://localhost:3000/x', plan),
        `http://localhost:${3000 + plan.portOffset}/x`
      );
      assert.equal(
        rewriteLoopbackPorts('ws://localhost:8821', plan),
        `ws://localhost:${8821 + plan.portOffset}`
      );
      assert.equal(nextDistDir(plan, 'web').startsWith('.'), true);

      const config = renderCloudAgentNextConfig(plan, {
        RUNTIME_STARTUP_MODE: 'downloaded',
        NATIVE_RUNTIME_IMAGE: 'runtime-free',
        RUNTIME_RELEASE_DESCRIPTOR: 'sha256:' + 'd'.repeat(64),
      });
      const vars = config.vars as Record<string, unknown>;
      assert.equal(vars.KILO_PORT_OFFSET, String(plan.portOffset));
      assert.equal(vars.STS_ISSUER, plan.origins.sts);
      assert.equal(vars.KILOCODE_BACKEND_BASE_URL, plan.origins.web);
      assert.equal(vars.RUNTIME_STARTUP_MODE, 'downloaded');
      assert.equal(vars.NATIVE_RUNTIME_IMAGE, 'runtime-free');
      assert.equal(
        vars.STS_BROKER_CALLER_HMAC_KEY,
        `synthetic-local-sts-broker-caller-key-cloud-agent-next-${plan.secrets.brokerKeySecret}`
      );
      assert.equal(
        (config.dev as { port: number }).port,
        ISOLATED_BASE_PORTS.cloudAgentNext + plan.portOffset
      );
      assert.equal(
        (config.hyperdrive as Array<{ localConnectionString: string }>)[0]?.localConnectionString,
        `postgres://postgres:postgres@localhost:${plan.ports.postgres}/${plan.names.database}`
      );
      assert.equal(
        (
          config.containers as Array<{ images: { 'runtime-free': { dockerfile: string } } }>
        )[0]?.images['runtime-free'].dockerfile.startsWith('/'),
        true
      );
      const services = config.services as Array<{ service: string }>;
      assert.equal(
        services.some(service => service.service === 'session-sync'),
        true
      );
      assert.throws(() =>
        renderCloudAgentNextConfig(plan, {
          RUNTIME_STARTUP_MODE: 'downloaded',
          NATIVE_RUNTIME_IMAGE: 'full' as 'runtime-free',
          RUNTIME_RELEASE_DESCRIPTOR: 'sha256:' + 'd'.repeat(64),
        })
      );
    } finally {
      releasePortOffsetLease(plan);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local boundary mocks cover mail, turnstile, stytch and stripe', async () => {
  const [mailgun, turnstile, stytch, stripe] = await freePorts(4);
  const secret = `whsec_${randomBytes(16).toString('hex')}`;
  const tlsCert = await mkdtemp(join(tmpdir(), 'isolated-mocks-'));
  const mocks = await startBoundaryMocks({
    ports: { mailgun: mailgun!, turnstile: turnstile!, stytch: stytch!, stripe: stripe! },
    apiToken: 'mock-token',
    stripeWebhookSecret: secret,
  });
  try {
    const mailResponse = await fetch(`${mocks.origins.mailgun}/v3/local.test/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        to: 'user@example.test',
        subject: 'Code',
        text: 'Your code is 123456',
      }).toString(),
    });
    assert.equal(mailResponse.status, 200);
    assert.equal(await mocks.mail.waitForCode('user@example.test', 1000), '123456');

    const turnstileResponse = await fetch(`${mocks.origins.turnstile}/turnstile/v0/siteverify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        secret: 's',
        response: 'local-action:email-sign-in',
        hostname: 'localhost',
      }).toString(),
    });
    assert.deepEqual(await turnstileResponse.json(), {
      success: true,
      'error-codes': [],
      hostname: 'localhost',
      action: 'email-sign-in',
    });

    const stytchResponse = await fetch(`${mocks.origins.stytch}/v1/fingerprint/lookup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ telemetry_id: 'telemetry-a' }),
    });
    const stytchBody = (await stytchResponse.json()) as {
      verdict: { action: string };
      fingerprints: { visitor_fingerprint: string };
    };
    assert.equal(stytchBody.verdict.action, 'ALLOW');
    assert.equal(stytchBody.fingerprints.visitor_fingerprint, 'local-telemetry-a-visitor');

    const sessionResponse = await fetch(`${mocks.origins.stripe}/v1/checkout/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        customer: 'cus_local',
        'line_items[0][price_data][unit_amount]': '2000',
        'metadata[kiloUserId]': 'user-1',
      }).toString(),
    });
    const session = (await sessionResponse.json()) as {
      id: string;
      metadata: Record<string, string>;
      payment_intent: string;
    };
    assert.equal(session.metadata.kiloUserId, 'user-1');
    assert.equal(mocks.stripe.sessions.length, 1);

    const payload = JSON.stringify({ id: 'evt_local', type: 'charge.succeeded' });
    const signature = mocks.stripe.signWebhook(payload);
    const timestamp = signature.split(',')[0]!.slice(2);
    const expected = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
    assert.equal(signature, `t=${timestamp},v1=${expected}`);
  } finally {
    await mocks.close();
    await rm(tlsCert, { recursive: true, force: true });
  }
});

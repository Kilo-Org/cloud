import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  ISOLATED_BASE_PORTS,
  ISOLATED_MOCK_SERVICES,
  MAX_PORT_OFFSET,
  assertLoopbackOrigin,
  assertOwnsRoot,
  claimPortOffsetLease,
  offsetsCollide,
  offsetCollidesWithBasePorts,
  planIsolatedEnvironment,
  readConnectionDescriptor,
  readOwnedConnectionDescriptor,
  readVerifiedBundleIdentity,
  releasePortOffsetLease,
  writeConnectionDescriptor,
  writeIsolatedPlanFiles,
} from './plan';
import { cleanupIsolatedInstance } from './lifecycle';
import {
  buildComposeEnv,
  buildInstanceEnv,
  buildUtsVarOverrides,
  renderCloudAgentNextConfig,
  rewriteLoopbackPorts,
} from './render';
import { startBoundaryMocks } from './mocks';
import { manifest, tempBundle } from './test-bundle';

async function tempWorktree(t: TestContext) {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'isolated-worktree-'));
  t.after(() => rm(worktreeRoot, { recursive: true, force: true }));
  return { worktreeRoot, bundleDir: await tempBundle(worktreeRoot) };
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

void test('offset collision checks and loopback origin validation', () => {
  assert.equal(offsetCollidesWithBasePorts(10), true);
  assert.equal(offsetCollidesWithBasePorts(100), true);
  assert.equal(offsetCollidesWithBasePorts(1010), true);
  assert.equal(offsetCollidesWithBasePorts(18), true);
  assert.equal(offsetsCollide(200, 1210), false);
  assert.equal(offsetCollidesWithBasePorts(200), false);
  assert.equal(offsetCollidesWithBasePorts(2800), false);
  assert.equal(offsetCollidesWithBasePorts(4900), false);
  assert.equal(offsetsCollide(100, 200), true);
  assert.equal(offsetsCollide(300, 310), true);
  assert.equal(offsetsCollide(300, 300), false);
  assert.equal(offsetCollidesWithBasePorts(0), false);
  for (const mock of Object.values(ISOLATED_MOCK_SERVICES)) {
    const difference = mock - ISOLATED_BASE_PORTS.localKms;
    assert.equal(offsetsCollide(1000, 1000 + difference), true);
  }
  assert.equal(offsetCollidesWithBasePorts(1000), true);
  assert.equal(offsetCollidesWithBasePorts(1001), false);
  assert.equal(offsetCollidesWithBasePorts(1002), false);
  assert.equal(offsetCollidesWithBasePorts(1003), false);

  assert.equal(assertLoopbackOrigin('http://localhost:3000', 'web'), 'http://localhost:3000');
  assert.equal(assertLoopbackOrigin('https://127.0.0.1:4443', 'stytch'), 'https://127.0.0.1:4443');
  for (const invalid of [
    'https://kilo.ai',
    'http://192.168.1.2:3000',
    'http://localhost.evil.test:3000',
    'ftp://localhost:3000',
  ]) {
    assert.throws(() => assertLoopbackOrigin(invalid, 'origin'), /loopback http\(s\) origin/);
  }
  const credentialed = new URL('http://localhost:3000');
  credentialed.username = 'local';
  assert.throws(
    () => assertLoopbackOrigin(credentialed.toString(), 'origin'),
    /loopback http\(s\) origin/
  );
});

void test('bundle identity accepts a verified local manifest and rejects corrupt inputs', async () => {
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

void test('two concurrent plans from one bundle get distinct roots, ports, names and secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-instances-'));
  try {
    const bundleDir = await tempBundle(root);
    const worktreeRoot = join(root, 'worktree');
    await mkdir(worktreeRoot, { recursive: true });
    const input = { worktreeRoot, label: 'isolated test', bundleDir };
    const [planA, planB] = await Promise.all([
      planIsolatedEnvironment(input),
      planIsolatedEnvironment(input),
    ]);
    try {
      assert.notEqual(planA.instanceId, planB.instanceId);
      assert.notEqual(planA.root, planB.root);
      assert.notEqual(planA.portOffset, planB.portOffset);
      assert.notEqual(planA.origins.web, planB.origins.web);
      assert.notEqual(planA.origins.uts, planB.origins.uts);
      assert.notEqual(planA.names.composeProject, planB.names.composeProject);
      assert.notEqual(planA.names.database, planB.names.database);
      assert.notEqual(planA.secrets.nextauthSecret, planB.secrets.nextauthSecret);
      assert.notEqual(planA.secrets.ownershipToken, planB.secrets.ownershipToken);
      const portsA = new Set(Object.values(planA.ports));
      assert.equal(
        Object.values(planB.ports).some(port => portsA.has(port)),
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
      const owner = {
        worktreeRoot,
        root: planA.root,
        instanceId: planA.instanceId,
        ownerToken: planA.secrets.ownershipToken,
      };
      assert.deepEqual(readOwnedConnectionDescriptor(owner), descriptor);
      assert.throws(
        () => assertOwnsRoot({ ...owner, ownerToken: 'wrong'.repeat(8) }),
        /ownership verification failed/
      );
      assert.throws(
        () => assertOwnsRoot({ ...owner, root: planB.root }),
        /ownership record is missing/
      );
      await assert.rejects(
        planIsolatedEnvironment({ ...input, portOffset: planA.portOffset }),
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

void test('an in-flight stale probe cannot reap a replacement or claim a colliding mock port', async t => {
  const plan = await planIsolatedEnvironment(await tempWorktree(t));
  const original = JSON.parse(await readFile(plan.leasePath, 'utf8'));
  const preferredOffset = Object.values(ISOLATED_MOCK_SERVICES)
    .flatMap(port => {
      const difference = port - ISOLATED_BASE_PORTS.localKms;
      return [plan.portOffset + difference, plan.portOffset - difference];
    })
    .find(
      offset => offset > 0 && offset <= MAX_PORT_OFFSET && !offsetCollidesWithBasePorts(offset)
    );
  assert.ok(preferredOffset);

  await writeFile(plan.leasePath, JSON.stringify({ ...original, pid: 2_147_483_647 }));
  const pending = claimPortOffsetLease({
    worktreeRoot: plan.worktreeRoot,
    root: `${plan.root}-contender`,
    instanceId: 'iso-contender',
    preferredOffset,
  });
  releasePortOffsetLease(plan);
  const replacement = claimPortOffsetLease({
    worktreeRoot: plan.worktreeRoot,
    root: `${plan.root}-replacement`,
    instanceId: 'iso-replacement',
    preferredOffset: plan.portOffset,
  });
  await Promise.all([assert.rejects(pending, /No collision-free local port offset/), replacement]);
  assert.equal(JSON.parse(await readFile(plan.leasePath, 'utf8')).instanceId, 'iso-replacement');
});

void test('idle dead, expired PID-less and malformed lease files can be reclaimed', async t => {
  const input = await tempWorktree(t);
  const plan = await planIsolatedEnvironment(input);
  const previous = {
    offset: plan.portOffset,
    root: plan.root,
    instanceId: plan.instanceId,
    createdAt: new Date(0).toISOString(),
  };
  for (const abandoned of [
    '{',
    '{}',
    JSON.stringify(previous),
    JSON.stringify({ ...previous, pid: 2_147_483_647 }),
  ]) {
    await writeFile(plan.leasePath, abandoned);
    const next = await planIsolatedEnvironment({ ...input, portOffset: plan.portOffset });
    releasePortOffsetLease(plan);
    const current = JSON.parse(await readFile(plan.leasePath, 'utf8'));
    assert.equal(current.instanceId, next.instanceId);
    assert.equal(current.pid, process.pid);
    releasePortOffsetLease(next);
    await assert.rejects(stat(next.leasePath), { code: 'ENOENT' });
  }
});

void test('age cannot evict a live owner, a starting legacy plan or a surviving mock listener', async t => {
  const input = await tempWorktree(t);
  const plan = await planIsolatedEnvironment(input);
  const previous = {
    offset: plan.portOffset,
    root: plan.root,
    instanceId: plan.instanceId,
    createdAt: new Date(0).toISOString(),
  };
  const assertRetained = async (record: typeof previous & { pid?: number }) => {
    const contents = JSON.stringify(record);
    await writeFile(plan.leasePath, contents);
    await assert.rejects(
      planIsolatedEnvironment({ ...input, portOffset: plan.portOffset }),
      /No collision-free local port offset/
    );
    assert.equal(await readFile(plan.leasePath, 'utf8'), contents);
  };
  await assertRetained({ ...previous, pid: process.pid });
  await assertRetained({ ...previous, createdAt: new Date().toISOString() });
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(plan.ports.mailgun, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await assertRetained({ ...previous, pid: 2_147_483_647 });
});

void test('neither startup nor stale release can take a replaced lease', async t => {
  const plan = await planIsolatedEnvironment(await tempWorktree(t));
  const lease = JSON.parse(await readFile(plan.leasePath, 'utf8'));
  for (const replacement of [
    { ...lease, instanceId: 'iso-other' },
    { ...lease, root: `${plan.root}-other` },
    { ...lease, createdAt: new Date(0).toISOString() },
    {},
  ]) {
    const contents = JSON.stringify(replacement);
    await writeFile(plan.leasePath, contents);
    assert.throws(() => writeIsolatedPlanFiles(plan), /lease ownership verification failed/);
    releasePortOffsetLease(plan);
    assert.equal(await readFile(plan.leasePath, 'utf8'), contents);
  }
  await assert.rejects(stat(plan.root), { code: 'ENOENT' });
});

void test('only fresh direct children of the isolated base can become owned roots', async t => {
  const input = await tempWorktree(t);
  const base = join(input.worktreeRoot, '.wrangler', 'isolated');
  const outside = await tempWorktree(t);
  for (const root of [
    input.worktreeRoot,
    outside.worktreeRoot,
    input.bundleDir,
    base,
    join(base, 'leases'),
    join(base, 'other', 'nested'),
  ]) {
    await assert.rejects(planIsolatedEnvironment({ ...input, root }), /direct child/);
  }
  const root = join(base, 'custom');
  const plan = await planIsolatedEnvironment({ ...input, root });
  await mkdir(root);
  await writeFile(plan.ownershipPath, 'not ours');
  await assert.rejects(planIsolatedEnvironment({ ...input, root }), /already exists/);
  assert.throws(() => writeIsolatedPlanFiles(plan), { code: 'EEXIST' });
  assert.deepEqual(await readdir(root), ['ownership.json']);
  assert.equal(await readFile(plan.ownershipPath, 'utf8'), 'not ours');

  await rename(root, join(base, 'original'));
  assert.throws(() => writeIsolatedPlanFiles({ ...plan, ownershipPath: plan.secretsPath }), {
    code: 'EEXIST',
  });
  await assert.rejects(stat(root), { code: 'ENOENT' });
  writeIsolatedPlanFiles(plan);
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.throws(() => writeIsolatedPlanFiles(plan), { code: 'EEXIST' });
});

void test('symlinks at the root, its ancestors or the leases directory cannot redirect writes', async t => {
  const target = await tempWorktree(t);
  for (const relative of ['.wrangler', '.wrangler/isolated', '.wrangler/isolated/leases']) {
    const input = await tempWorktree(t);
    const path = join(input.worktreeRoot, relative);
    await mkdir(join(path, '..'), { recursive: true });
    await symlink(target.worktreeRoot, path, 'dir');
    await assert.rejects(planIsolatedEnvironment(input), /symlink/);
  }
  const input = await tempWorktree(t);
  const plan = await planIsolatedEnvironment(input);
  await symlink(target.worktreeRoot, plan.root, 'dir');
  await assert.rejects(planIsolatedEnvironment({ ...input, root: plan.root }), /symlink/);
  assert.throws(() => writeIsolatedPlanFiles(plan), /symlink/);
  assert.deepEqual(await readdir(target.worktreeRoot), ['bundle']);
});

void test('cleanup checks the trusted worktree, owner and descriptor before touching resources', async t => {
  const plan = await planIsolatedEnvironment(await tempWorktree(t));
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  const owner = {
    worktreeRoot: plan.worktreeRoot,
    root: plan.root,
    instanceId: plan.instanceId,
    ownerToken: plan.secrets.ownershipToken,
  };
  const other = await tempWorktree(t);
  await assert.rejects(
    cleanupIsolatedInstance({ ...owner, worktreeRoot: other.worktreeRoot }),
    /direct child/
  );
  await assert.rejects(
    cleanupIsolatedInstance({ ...owner, ownerToken: 'wrong' }),
    /ownership verification failed/
  );
  for (const mismatch of [
    { worktreeRoot: other.worktreeRoot },
    { root: other.worktreeRoot },
    { stateRoot: other.worktreeRoot },
    { registryPath: other.worktreeRoot },
    { instanceId: 'iso-other' },
    { portOffset: plan.portOffset + 1 },
    { names: { ...plan.names, composeProject: 'other' } },
    { ports: { ...plan.ports, web: 3000 } },
  ]) {
    await writeFile(plan.descriptorPath, JSON.stringify({ ...plan.descriptor, ...mismatch }));
    await assert.rejects(cleanupIsolatedInstance(owner), /descriptor does not match ownership/);
  }
  await writeFile(plan.descriptorPath, JSON.stringify(plan.descriptor));
  const moved = join(other.worktreeRoot, 'moved');
  await rename(plan.root, moved);
  await symlink(moved, plan.root, 'dir');
  await assert.rejects(cleanupIsolatedInstance(owner), /symlink/);
  assert.equal(
    readConnectionDescriptor(join(moved, 'connection.json')).instanceId,
    plan.instanceId
  );
  assert.equal(JSON.parse(await readFile(plan.leasePath, 'utf8')).instanceId, plan.instanceId);
});

void test('connection descriptors reject non-loopback origins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-descriptor-'));
  try {
    const bundleDir = await tempBundle(root);
    const plan = await planIsolatedEnvironment({
      worktreeRoot: root,
      bundleDir,
    });
    writeIsolatedPlanFiles(plan);
    writeConnectionDescriptor(plan);
    releasePortOffsetLease(plan);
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

void test('instance env, compose env and cloud-agent config are offset and isolated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'isolated-render-'));
  try {
    const bundleDir = await tempBundle(root);
    await symlink(join(process.cwd(), 'services'), join(root, 'services'), 'dir');
    const plan = await planIsolatedEnvironment({
      worktreeRoot: root,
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

void test('local boundary mocks cover mail, turnstile, stytch and stripe', async () => {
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

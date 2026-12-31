import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  cleanupIsolatedInstance,
  prepareNextApp,
  probeHttp,
  recordService,
  startLongRunning,
  stopServiceGroups,
} from './lifecycle';
import { planIsolatedEnvironment, writeConnectionDescriptor, writeIsolatedPlanFiles } from './plan';
import { tempBundle } from './test-bundle';

function worktree(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'local-lifecycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

void test('readiness rejects server failures even for probes without an explicit status list', async t => {
  let status = 503;
  const server = createServer((_, response) => response.writeHead(status).end());
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  assert.equal(await probeHttp(url), false);
  status = 404;
  assert.equal(await probeHttp(url), true);
  assert.equal(await probeHttp(url, { expectStatus: [200] }), false);
});

void test('Next generates project files in each instance without touching shared config or local env files', t => {
  const worktreeRoot = worktree(t);
  const app = join(worktreeRoot, 'apps', 'web');
  for (const dir of ['packages', 'services', 'config', 'apps/web/src']) {
    mkdirSync(join(worktreeRoot, dir), { recursive: true });
  }
  writeFileSync(join(app, 'tsconfig.json'), '{}');
  writeFileSync(join(app, '.env.local'), '');
  for (const stateRoot of [join(worktreeRoot, 'a'), join(worktreeRoot, 'b')]) {
    const directory = prepareNextApp({ worktreeRoot, stateRoot }, 'web');
    assert.equal(readFileSync(join(directory, 'tsconfig.json'), 'utf8'), '{}');
    assert.ok(!existsSync(join(directory, '.env.local')));
    writeFileSync(join(directory, 'tsconfig.json'), stateRoot);
    writeFileSync(join(directory, 'next-env.d.ts'), stateRoot);
  }
  assert.equal(readFileSync(join(app, 'tsconfig.json'), 'utf8'), '{}');
  assert.ok(!existsSync(join(app, 'next-env.d.ts')));
});

void test('crash recovery verifies an orphaned listener in its wrapper group and escalates SIGTERM', async t => {
  const worktreeRoot = worktree(t);
  const plan = await planIsolatedEnvironment({
    worktreeRoot,
    bundleDir: await tempBundle(worktreeRoot),
  });
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  const { web: port } = plan.ports;
  const listener = `process.on('SIGTERM', () => {});
    require('node:http').createServer((_,res) => res.end()).listen(${port}, '127.0.0.1', () => {
      console.log(process.env.PARENT_ONLY ?? 'isolated'); process.send('ready');
    });`;
  const wrapper = `const child = require('node:child_process').fork('-e', [${JSON.stringify(listener)}]);
    child.once('message', () => process.exit(0));`;
  process.env.PARENT_ONLY = 'ambient';
  t.after(() => {
    delete process.env.PARENT_ONLY;
  });
  const service = startLongRunning({
    name: 'web',
    cwd: plan.root,
    command: process.execPath,
    args: ['-e', wrapper],
    env: {},
    logPath: join(plan.logsDir, 'wrapper.log'),
    port,
    origin: plan.origins.web,
  });
  const runtime = { dockerStarted: false, processes: [] };
  t.after(async () => {
    await stopServiceGroups(runtime, 100);
  });
  recordService(plan.root, runtime, service);
  assert.deepEqual(await once(service.child, 'exit'), [0, null]);
  assert.equal(readFileSync(service.logPath, 'utf8').trim(), 'isolated');
  assert.equal(await probeHttp(service.origin), true);
  assert.deepEqual(JSON.parse(readFileSync(join(plan.root, 'pids.json'), 'utf8')), runtime);
  await stopServiceGroups(runtime, 100);
  assert.equal(await probeHttp(service.origin), false);
  const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
  await cleanupIsolatedInstance(owner);
  await cleanupIsolatedInstance(owner);
  assert.ok(!existsSync(plan.leasePath));
});

void test('failed Docker cleanup retains recovery records, releases its lease and retries without compose.env', async t => {
  const worktreeRoot = worktree(t);
  const plan = await planIsolatedEnvironment({
    worktreeRoot,
    bundleDir: await tempBundle(worktreeRoot),
  });
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  writeFileSync(
    join(plan.root, 'pids.json'),
    JSON.stringify({ dockerStarted: true, processes: [] })
  );
  const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
  const path = process.env.PATH;
  process.env.PATH = `${worktreeRoot}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const docker = join(worktreeRoot, 'docker');
  writeFileSync(docker, '#!/bin/sh\nif [ "$1" = compose ]; then exit 1; fi\n', { mode: 0o700 });
  await assert.rejects(cleanupIsolatedInstance(owner), AggregateError);
  assert.ok(existsSync(plan.descriptorPath));
  assert.ok(!existsSync(plan.leasePath));
  assert.ok(existsSync(join(plan.root, 'compose.env')));
  writeFileSync(docker, '#!/bin/sh\nif [ "$1" = ps ]; then echo unexpected; fi\n');
  await assert.rejects(cleanupIsolatedInstance(owner), AggregateError);
  assert.ok(existsSync(plan.ownershipPath));
  writeFileSync(docker, '#!/bin/sh\nexit 0\n');
  await cleanupIsolatedInstance(owner);
  assert.ok(!existsSync(plan.root));
});

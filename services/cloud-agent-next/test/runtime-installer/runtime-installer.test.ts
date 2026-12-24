import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fixtureRuntime } from './fixtures.js';
import { renderRuntimeBootstrap } from '../../src/sandbox-control/runtime-bootstrap.js';
import {
  GIT_CREDENTIAL_HELPER,
  GIT_SIGNING_HELPER,
} from '../../src/shared/runtime-distribution.js';
import { sha256, writeTarEntries, type PackagedRuntime } from '../../scripts/publish-runtime.js';

const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const image = process.env.RUNTIME_INSTALLER_TEST_IMAGE ?? 'ca-runtime-installer-process:local';
const credential = 'local-test-wrapper-credential';
let temporary: string;
let port: number;
let grant: string;
let objects = new Map<string, Uint8Array>();
let reports: Array<Record<string, unknown>> = [];
let requests: string[] = [];
let responseMode: 'normal' | 'unauthorized' | 'missing' | 'corrupt' | 'stall' = 'normal';
let heldHash: string | undefined;
let releaseHeld: (() => void) | undefined;
let held = false;
const names = new Set<string>();

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/startup-failed') {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 1024) break;
    }
    const data = JSON.parse(body);
    reports.push({
      ...data,
      authenticated: request.headers.authorization === `Bearer ${credential}`,
    });
    response.writeHead(204);
    response.end();
    return;
  }
  const hash = url.pathname.split('/').at(-1) ?? '';
  requests.push(hash);
  if (hash === heldHash) {
    held = true;
    await new Promise<void>(resolve => {
      releaseHeld = resolve;
    });
  }
  if (responseMode === 'stall') {
    await new Promise<void>(resolve => setTimeout(resolve, 7000));
  }
  const bytes = objects.get(hash);
  if (responseMode === 'unauthorized' || request.headers.authorization !== `Bearer ${grant}`) {
    response.writeHead(401);
    response.end();
    return;
  }
  if (responseMode === 'missing' || !bytes) {
    response.writeHead(404);
    response.end();
    return;
  }
  const body =
    responseMode === 'corrupt'
      ? Uint8Array.from(bytes, (value, index) => (index === 0 ? value ^ 1 : value))
      : bytes;
  response.writeHead(200, {
    'Content-Type': 'application/zstd',
    'Content-Length': body.byteLength,
  });
  response.end(body);
});

before(async () => {
  if (!process.env.RUNTIME_INSTALLER_TEST_IMAGE) {
    const wrapper = spawnSync('pnpm', ['run', 'build:wrapper'], {
      cwd: serviceRoot,
      stdio: 'inherit',
    });
    assert.equal(wrapper.status, 0, 'wrapper build');
    const build = spawnSync(
      'docker',
      [
        'build',
        '--platform',
        'linux/amd64',
        '-t',
        image,
        '-f',
        'Dockerfile.containers.runtime-free',
        '.',
      ],
      { cwd: serviceRoot, stdio: 'inherit' }
    );
    assert.equal(build.status, 0, 'Dockerfile.containers.runtime-free build');
  }
  await new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  port = address.port;
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ca-runtime-installer-'));
});

after(async () => {
  releaseHeld?.();
  for (const name of names) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await fs.rm(temporary, { recursive: true, force: true });
});

async function setup() {
  const root = path.join(temporary, randomUUID());
  for (const child of ['platform', 'workspace', 'home/.config'])
    await fs.mkdir(path.join(root, child), { recursive: true });
  await fs.writeFile(path.join(root, 'workspace/user-file'), 'user-file');
  await fs.writeFile(path.join(root, 'home/.config/user.json'), '{"preference":"keep"}');
  await fs.mkdir(path.join(root, 'workspace/node_modules/user-tool'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'workspace/node_modules/user-tool/run'),
    '#!/bin/sh\nprintf dependency-kept\n',
    { mode: 0o755 }
  );
  grant = randomUUID();
  objects = new Map();
  reports = [];
  requests = [];
  responseMode = 'normal';
  heldHash = undefined;
  held = false;
  releaseHeld = undefined;
  return root;
}

function select(runtime: PackagedRuntime) {
  objects.set(runtime.cli.sha256, runtime.cli.bytes);
  objects.set(runtime.control.sha256, runtime.control.bytes);
}

function command(
  runtime: PackagedRuntime,
  deadlineAt = Date.now() + 30_000,
  runAllocationId = randomUUID()
) {
  const origin = `http://host.docker.internal:${port}`;
  return renderRuntimeBootstrap({
    descriptor: JSON.stringify(runtime.descriptor),
    artifactBaseUrl: `${origin}/objects/`,
    reportUrl: `${origin}/startup-failed`,
    allocationId: runAllocationId,
    grant,
    deadlineAt,
  });
}

function run(
  root: string | null,
  runtime: PackagedRuntime,
  options: {
    deadlineAt?: number;
    poison?: boolean;
    env?: Record<string, string>;
    credential?: string;
    readOnlyCli?: boolean;
    /** Start a container that stays idle; the caller execs into it. */
    background?: boolean;
  } = {}
) {
  const name = `ca-runtime-installer-${randomUUID()}`;
  const allocationId = randomUUID();
  names.add(name);
  const args = [
    'run',
    '--rm',
    '--name',
    name,
    '--platform',
    'linux/amd64',
    ...(process.platform === 'linux' ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
    ...(root === null
      ? []
      : [
          '--mount',
          `type=bind,src=${path.join(root, 'platform')},dst=/opt/kilo-cloud`,
          '--mount',
          `type=bind,src=${path.join(root, 'workspace')},dst=/workspace/app`,
          '--mount',
          `type=bind,src=${path.join(root, 'home')},dst=/root`,
        ]),
    ...(root !== null && options.readOnlyCli === true
      ? [
          '--mount',
          `type=bind,src=${path.join(root, 'readonly-cli')},dst=/opt/kilo-cloud/cli,readonly`,
        ]
      : []),
    '--env',
    `SANDBOX_CONTROL_CREDENTIAL=${options.credential ?? credential}`,
    '--env',
    'SANDBOX_CONTROL_URL=ws://unused.local',
    '--env',
    'CLOUD_AGENT_SENTRY_DSN=https://test-public-key@sentry.invalid/1',
    '--env',
    'CLOUD_AGENT_SENTRY_ENVIRONMENT=runtime-installer-test',
    ...Object.entries(options.env ?? {}).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    ...(options.poison
      ? [
          '--env',
          'PATH=/workspace/app/poison',
          '--env',
          'NODE_OPTIONS=--require /workspace/app/poison.cjs',
          '--env',
          'BUN_OPTIONS=--preload /workspace/app/poison.cjs',
          '--env',
          'CONTROL_PLANE_WRAPPER_COMMAND=exit 99',
          '--env',
          'KILO_RUNTIME_CLI_PATH=/workspace/app/old-kilo',
        ]
      : []),
    '--entrypoint',
    '/bin/sh',
    image,
    ...(options.background === true
      ? ['-c', 'sleep 600']
      : command(runtime, options.deadlineAt, allocationId).argv.slice(1)),
  ];
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  const completed = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.on('error', () => reject(new Error('Cannot start installer container')));
      child.on('exit', code => {
        names.delete(name);
        resolve({
          code,
          stdout: stdout.replaceAll(grant, '[redacted]'),
          stderr: stderr.replaceAll(grant, '[redacted]'),
        });
      });
    }
  );
  return { name, allocationId, completed };
}

async function succeeds(
  root: string,
  runtime: PackagedRuntime,
  options: { poison?: boolean; env?: Record<string, string> } = {}
) {
  select(runtime);
  const result = await run(root, runtime, options).completed;
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(await fs.readFile(path.join(root, 'workspace/observed.json'), 'utf8'));
}

/** A report with the identity fields the route checked, for deep comparison. */
function reportIdentity(report: Record<string, unknown>) {
  return {
    allocationId: report.allocationId,
    code: report.code,
    authenticated: report.authenticated,
  };
}

/** Reports that belong to one bootstrap run. */
function reportsFor(runAllocationId: string): Array<Record<string, unknown>> {
  return reports.filter(report => report.allocationId === runAllocationId);
}

async function fails(
  root: string,
  runtime: PackagedRuntime,
  expected: string,
  exit: number,
  options: { deadlineAt?: number } = {}
) {
  select(runtime);
  const invocation = run(root, runtime, options);
  const result = await invocation.completed;
  assert.equal(result.code, exit, result.stderr);
  // Reports carry the run's own allocation id, so a late report from another
  // container cannot satisfy or break this assertion.
  assert.deepEqual(reportsFor(invocation.allocationId).map(reportIdentity), [
    { allocationId: invocation.allocationId, code: expected, authenticated: true },
  ]);
  await assert.rejects(fs.access(path.join(root, 'workspace/starts-B')));
}

void test('optional proxy and CA settings preserve absence and configured values', async () => {
  const runtime = await fixtureRuntime();
  const settings = {
    HTTPS_PROXY: 'http://proxy.test:3128',
    HTTP_PROXY: 'http://proxy.test:3128',
    NO_PROXY: 'host.docker.internal,localhost,127.0.0.1,::1',
    NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
    SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
    SSL_CERT_DIR: '/etc/ssl/certs',
    GIT_SSL_CAINFO: '/workspace/app/custom ca.pem',
    CURL_CA_BUNDLE: '/etc/ssl/certs/ca-certificates.crt',
    REQUESTS_CA_BUNDLE: '/etc/ssl/certs/ca-certificates.crt',
  };
  const absent = await succeeds(await setup(), runtime);
  for (const name of Object.keys(settings)) assert.equal(absent.env[name], undefined, name);
  const configured = await succeeds(await setup(), runtime, { env: settings });
  for (const [name, value] of Object.entries(settings))
    assert.equal(configured.env[name], value, name);
});

void test('fresh bootstrap selects the runtime and leaves user files, configuration and an executable dependency intact', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime();
  const observed = await succeeds(root, runtime);
  assert.equal(observed.id, 'B');
  const logsDirectory = await fs.stat(path.join(root, 'platform/logs'));
  assert.equal(logsDirectory.isDirectory(), true);
  assert.equal(logsDirectory.mode & 0o777, 0o755);
  assert.deepEqual(observed.pid1.split('\0').filter(Boolean), [
    '/bin/sh',
    '/usr/local/bin/kilocode-control-plane-supervisor.sh',
  ]);
  assert.equal(await fs.readFile(path.join(root, 'workspace/user-file'), 'utf8'), 'user-file');
  assert.equal(
    await fs.readFile(path.join(root, 'home/.config/user.json'), 'utf8'),
    '{"preference":"keep"}'
  );
  const dependency = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--platform',
      'linux/amd64',
      '--mount',
      `type=bind,src=${path.join(root, 'workspace')},dst=/workspace/app`,
      '--entrypoint',
      '/workspace/app/node_modules/user-tool/run',
      image,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(dependency.stdout, 'dependency-kept');
  assert.equal(dependency.status, 0);
});

void test('restore-like A files never run again when B replaces the selected runtime; profiles cannot select A', async () => {
  const root = await setup();
  await succeeds(root, await fixtureRuntime('A'));
  await fs.writeFile(
    path.join(root, 'workspace/poison.cjs'),
    "require('node:fs').writeFileSync('/workspace/app/poisoned', 'yes')"
  );
  await fs.writeFile(path.join(root, 'home/.profile'), 'touch /workspace/app/poisoned\n');
  const observed = await succeeds(root, await fixtureRuntime('B'), { poison: true });
  assert.equal(observed.id, 'B');
  assert.equal(
    (await fs.readFile(path.join(root, 'workspace/starts-A'), 'utf8')).split('start').length - 1,
    1
  );
  await assert.rejects(fs.access(path.join(root, 'workspace/poisoned')));
  assert.equal(observed.env.SANDBOX_CONTROL_CREDENTIAL, credential);
  assert.equal(observed.env.CLOUD_AGENT_SENTRY_DSN, 'https://test-public-key@sentry.invalid/1');
  assert.equal(observed.env.CLOUD_AGENT_SENTRY_ENVIRONMENT, 'runtime-installer-test');
  assert.equal(observed.env.NODE_OPTIONS, undefined);
});

void test('cached verified archives repair a changed extracted file through fresh extraction', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime();
  const first = await succeeds(root, runtime);
  const relative = first.env.KILO_RUNTIME_CLI_PATH.replace('/opt/kilo-cloud/', '');
  await fs.writeFile(path.join(root, 'platform', relative), '#!/bin/sh\nexit 91\n');
  const count = requests.length;
  responseMode = 'unauthorized';
  const second = await succeeds(root, runtime);
  assert.equal(second.id, 'B');
  assert.notEqual(second.env.KILO_RUNTIME_CLI_PATH, first.env.KILO_RUNTIME_CLI_PATH);
  assert.equal(requests.length, count);
});

void test('after handoff the grant is absent from probe, supervisor, argv, retained processes and created platform files', async () => {
  const root = await setup();
  const observed = await succeeds(root, await fixtureRuntime());
  assert.equal(JSON.stringify(observed).includes(grant), false);
  assert.equal(
    (await fs.readFile(path.join(root, 'workspace/probe-env.json'), 'utf8')).includes(grant),
    false
  );
  async function inspect(directory: string): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await inspect(file);
      else if (entry.isFile())
        assert.equal((await fs.readFile(file)).includes(Buffer.from(grant)), false);
    }
  }
  await inspect(path.join(root, 'platform'));
});

for (const [mode, code, exit] of [
  ['unauthorized', 'artifact_unauthorized', 71],
  ['missing', 'artifact_unavailable', 70],
  ['corrupt', 'artifact_invalid', 73],
] as const) {
  void test(`${mode} artifacts report once and never run a captured runtime`, async () => {
    const root = await setup();
    await succeeds(root, await fixtureRuntime('A'));
    responseMode = mode;
    await fails(root, await fixtureRuntime('B'), code, exit);
    assert.equal(
      (await fs.readFile(path.join(root, 'workspace/starts-A'), 'utf8')).split('start').length - 1,
      1
    );
  });
}

void test('incompatible base, failed CLI probe and missing supervisor have specific reports', async () => {
  for (const variant of ['base', 'probe', 'supervisor'] as const) {
    const root = await setup();
    const runtime = await fixtureRuntime('B', 'B', {
      probeFailure: variant === 'probe',
      missingSupervisor: variant === 'supervisor',
    });
    if (variant === 'base') runtime.descriptor.platform.arch = 'arm64';
    await fails(
      root,
      runtime,
      variant === 'base'
        ? 'base_incompatible'
        : variant === 'probe'
          ? 'cli_probe_failed'
          : 'supervisor_missing',
      variant === 'base' ? 72 : variant === 'probe' ? 76 : 77
    );
  }
});

void test('an absolute install deadline bounds an unavailable artifact and reports the deadline', async () => {
  const root = await setup();
  responseMode = 'stall';
  await fails(root, await fixtureRuntime(), 'deadline_exceeded', 75, {
    deadlineAt: Date.now() + 5000,
  });
});

void test('archive traversal and link entries cannot change a user sentinel', async () => {
  for (const variant of ['traversal', 'symlink'] as const) {
    const root = await setup();
    const runtime = await fixtureRuntime();
    const tar = writeTarEntries([
      {
        path: variant === 'traversal' ? '../outside' : 'escape',
        mode: 0o755,
        bytes: Buffer.from('wrong'),
      },
    ]);
    if (variant === 'symlink') {
      tar[156] = 50;
      tar.set(Buffer.from('/workspace/app/user-file'), 157);
      tar.fill(0, 148, 156);
      tar.fill(32, 148, 156);
      const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
      tar.set(Buffer.from(checksum.toString(8).padStart(7, '0') + '\0'), 148);
    }
    const bytes = zstdCompressSync(tar);
    runtime.cli = { sha256: sha256(bytes), bytes };
    runtime.descriptor.artifacts[0] = {
      role: 'cli',
      sha256: runtime.cli.sha256,
      transferBytes: bytes.byteLength,
      expandedBytes: 5,
      fileCount: 1,
    };
    runtime.descriptor.inventory[0] = [
      'cli',
      'package/bin/kilo',
      0o755,
      5,
      sha256(Buffer.from('wrong')),
    ];
    await fails(root, runtime, 'artifact_invalid', 73);
    assert.equal(await fs.readFile(path.join(root, 'workspace/user-file'), 'utf8'), 'user-file');
    await assert.rejects(fs.access(path.join(root, 'platform/outside')));
  }
});

void test('a restored symlink in a platform directory cannot redirect extraction', async () => {
  const root = await setup();
  await fs.symlink('/workspace/app', path.join(root, 'platform/cli'));
  await fails(root, await fixtureRuntime(), 'artifact_invalid', 73);
  assert.equal(await fs.readFile(path.join(root, 'workspace/user-file'), 'utf8'), 'user-file');
  assert.deepEqual(await fs.readdir(path.join(root, 'workspace/node_modules')), ['user-tool']);
});

void test('a symlink at the sandbox log directory is rejected as an invalid runtime artifact', async () => {
  const root = await setup();
  await fs.symlink('/workspace/app', path.join(root, 'platform/logs'));
  await fails(root, await fixtureRuntime(), 'artifact_invalid', 73);
});

async function waitHeld() {
  const end = Date.now() + 10_000;
  while (!held && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(held, true, 'installer reached the held payload');
}

async function waitRunning(name: string) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const state = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', name], {
      encoding: 'utf8',
    });
    if (state.stdout?.trim() === 'true') return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('container did not reach the running state');
}

void test('fresh runtime image isolates workspace, tenant and replacement state', async () => {
  await setup();
  const runtime = await fixtureRuntime('A', 'fresh', { holdSupervisor: true });
  select(runtime);
  const start = async (identity: string, marker?: string) => {
    const container = run(null, runtime, {
      credential: `fixture-${identity}`,
      ...(marker === undefined ? {} : { env: { ALLOCATION_MARKER: marker } }),
    });
    const probe = 'test -s /workspace/app/observed.json';
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      if (spawnSync('docker', ['exec', container.name, '/bin/sh', '-c', probe]).status === 0)
        return container;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('fresh runtime bootstrap did not reach the supervisor');
  };
  const exec = (container: string, script: string) => {
    const result = spawnSync('docker', ['exec', container, '/usr/local/bin/node', '-e', script], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const owner = await start('tenant-a/workspace-a', 'owner-only');
  exec(
    owner.name,
    `
    const fs = require('node:fs');
    for (const path of ['/workspace/app/private-marker', '/root/private-marker', '/root/credential-marker']) {
      fs.writeFileSync(path, 'synthetic-owner-only');
    }
    fs.symlinkSync('/usr/bin/sleep', '/tmp/fresh-owner-process-marker');
    const child = require('node:child_process').spawn('/tmp/fresh-owner-process-marker', ['59'], {
      detached: true, stdio: 'ignore'
    });
    child.unref();
    console.log(JSON.stringify(true));
  `
  );
  const inspect = (name: string, identity: string) =>
    exec(
      name,
      `
      const fs = require('node:fs');
      const found = fs.readdirSync('/proc').filter(name => /^\\d+$/.test(name)).some(pid => {
        try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes('/tmp/fresh-owner-process-marker'); }
        catch { return false; }
      });
      console.log(JSON.stringify({
        workspace: fs.existsSync('/workspace/app/private-marker'),
        home: fs.existsSync('/root/private-marker'),
        credentialFile: fs.existsSync('/root/credential-marker'),
        credentialBound: process.env.SANDBOX_CONTROL_CREDENTIAL === ${JSON.stringify(`fixture-${identity}`)},
        environment: process.env.ALLOCATION_MARKER === 'owner-only',
        process: found,
      }));
    `
    );
  assert.deepEqual(inspect(owner.name, 'tenant-a/workspace-a'), {
    workspace: true,
    home: true,
    credentialFile: true,
    credentialBound: true,
    environment: true,
    process: true,
  });
  const empty = {
    workspace: false,
    home: false,
    credentialFile: false,
    credentialBound: true,
    environment: false,
    process: false,
  };
  for (const identity of ['tenant-a/workspace-b', 'tenant-b/workspace-a']) {
    const other = await start(identity);
    assert.deepEqual(inspect(other.name, identity), empty);
    assert.equal(spawnSync('docker', ['stop', '--time', '0', other.name]).status, 0);
    await other.completed;
  }
  assert.equal(spawnSync('docker', ['stop', '--time', '0', owner.name]).status, 0);
  await owner.completed;
  const replacementIdentity = 'tenant-a/workspace-a/replacement';
  const replacement = await start(replacementIdentity);
  assert.notEqual(replacement.allocationId, owner.allocationId);
  assert.deepEqual(inspect(replacement.name, replacementIdentity), empty);
});

/** Wait until the customer-named process itself holds the setup lock. */
async function waitForHolder(name: string) {
  const probe = [
    'for p in /proc/[0-9]*; do',
    '  [ "$(readlink $p/fd/9 2>/dev/null)" = /opt/kilo-cloud/.setup.lock ] || continue;',
    '  grep -q FLOCK $p/fdinfo/9 2>/dev/null || continue;',
    '  [ "$(cat $p/comm)" = customer-tool ] && exit 0;',
    'done; exit 1',
  ].join('\n');
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (spawnSync('docker', ['exec', name, 'sh', '-c', probe]).status === 0) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('the customer-tool process did not hold the setup lock');
}

void test('an interrupted install keeps the complete old active release and the next start succeeds', async () => {
  const root = await setup();
  await succeeds(root, await fixtureRuntime('A'));
  const active = await fs.readlink(path.join(root, 'platform/active'));
  const runtime = await fixtureRuntime();
  select(runtime);
  heldHash = runtime.control.sha256;
  const pending = run(root, runtime);
  await waitHeld();
  spawnSync('docker', ['stop', '--time', '0', pending.name], { stdio: 'ignore' });
  await pending.completed;
  assert.equal(await fs.readlink(path.join(root, 'platform/active')), active);
  releaseHeld?.();
  heldHash = undefined;
  const observed = await succeeds(root, runtime);
  assert.equal(observed.id, 'B');
});

void test('concurrent setup is excluded while the first installer owns the lock', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime();
  select(runtime);
  heldHash = runtime.control.sha256;
  const pending = run(root, runtime);
  await waitHeld();
  const secondAllocationId = randomUUID();
  const invocation = command(runtime, undefined, secondAllocationId).argv;
  const second = spawn(
    'docker',
    ['exec', '--env', `SANDBOX_CONTROL_CREDENTIAL=${credential}`, pending.name, ...invocation],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  const code = await new Promise<number | null>(resolve => second.on('exit', resolve));
  assert.equal(code, 74);
  // The second bootstrap reports the holder of the setup lock, not the code alone.
  const conflictReports = reportsFor(secondAllocationId);
  assert.equal(conflictReports.length, 1);
  const [conflict] = conflictReports;
  assert.equal(conflict?.code, 'install_interrupted');
  assert.equal(conflict?.lock, 'held');
  assert.equal(conflict?.stage, 'lock');
  assert.equal(typeof conflict?.lockHolderPid, 'number');
  // The holder is the first bootstrap shell: a fixed platform label, not a
  // redacted placeholder.
  assert.equal(conflict?.lockHolderCommand, 'sh');
  releaseHeld?.();
  heldHash = undefined;
  const result = await pending.completed;
  assert.equal(result.code, 0, result.stderr);
});

void test('a lock holder with a customer process name is reported as unknown', async () => {
  const root = await setup();
  // The harness owns the container's host mapping, so the bootstrap can report.
  const holderContainer = run(root, await fixtureRuntime(), { background: true });
  await waitRunning(holderContainer.name);
  const holder = spawn(
    'docker',
    [
      'exec',
      holderContainer.name,
      '/bin/sh',
      '-c',
      // A copied shell with a customer-like name holds the lock. The descriptor
      // survives the exec, so the lock is held by a process called customer-tool.
      // Its pid is written out so the report can be checked against it.
      "cp /bin/sh /tmp/customer-tool && echo $$ > /opt/kilo-cloud/holder.pid && exec 9>/opt/kilo-cloud/.setup.lock && flock -n 9 && exec /tmp/customer-tool -c 'while :; do sleep 60; done'",
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  holder.on('error', () => undefined);
  await waitForHolder(holderContainer.name);
  const holderPid = Number(await fs.readFile(path.join(root, 'platform', 'holder.pid'), 'utf8'));
  assert.ok(Number.isInteger(holderPid) && holderPid > 0);
  const runtime = await fixtureRuntime();
  select(runtime);
  const secondAllocationId = randomUUID();
  const invocation = command(runtime, undefined, secondAllocationId).argv;
  const second = spawn(
    'docker',
    [
      'exec',
      '--env',
      `SANDBOX_CONTROL_CREDENTIAL=${credential}`,
      holderContainer.name,
      ...invocation,
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  const code = await new Promise<number | null>(resolve => second.on('exit', resolve));
  assert.equal(code, 74);
  const conflictReports = reportsFor(secondAllocationId);
  assert.equal(conflictReports.length, 1);
  const [conflict] = conflictReports;
  assert.equal(conflict?.lock, 'held');
  assert.equal(conflict?.stage, 'lock');
  // The pid belongs to the holder whose label is reported.
  assert.equal(conflict?.lockHolderPid, holderPid);
  // The raw process name never leaves the container.
  assert.equal(conflict?.lockHolderCommand, 'unknown');
});

void test('the setup lock stays held by the supervisor and protects files used by its processes', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime('B', 'B', { holdSupervisor: true });
  select(runtime);
  const pending = run(root, runtime);
  const end = Date.now() + 10_000;
  let observed;
  while (Date.now() < end) {
    try {
      observed = JSON.parse(await fs.readFile(path.join(root, 'workspace/observed.json'), 'utf8'));
      break;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  assert.ok(observed, 'the selected wrapper ran');
  const active = await fs.readlink(path.join(root, 'platform/active'));
  const next = await fixtureRuntime('A');
  const invocation = command(next).argv;
  const second = spawn(
    'docker',
    ['exec', '--env', `SANDBOX_CONTROL_CREDENTIAL=${credential}`, pending.name, ...invocation],
    { stdio: ['ignore', 'ignore', 'ignore'] }
  );
  const code = await new Promise<number | null>(resolve => second.on('exit', resolve));
  assert.equal(code, 74);
  assert.equal(await fs.readlink(path.join(root, 'platform/active')), active);
  await fs.access(
    path.join(root, 'platform', observed.env.KILO_RUNTIME_CLI_PATH.replace('/opt/kilo-cloud/', ''))
  );
  spawnSync('docker', ['stop', '--time', '0', pending.name], { stdio: 'ignore' });
  await pending.completed;
});

void test('the archive cache stays bounded across runtime changes and failed attempts', async () => {
  const root = await setup();
  await succeeds(root, await fixtureRuntime('A'));
  for (const id of ['B', 'C', 'D', 'E']) {
    await succeeds(root, await fixtureRuntime('B', id));
    const cache = await fs.readdir(path.join(root, 'platform/archives'));
    assert.ok(cache.length <= 4);
  }
  await fs.writeFile(
    path.join(root, 'platform/archives', '0'.repeat(64) + '.tar.zst.tmp-' + randomUUID()),
    'interrupted'
  );
  const bad = await fixtureRuntime('B', 'F', { missingSupervisor: true });
  // Successful B starts exist already; this case checks cache state, not that marker.
  select(bad);
  const result = await run(root, bad).completed;
  assert.equal(result.code, 77);
  const cache = await fs.readdir(path.join(root, 'platform/archives'));
  assert.ok(cache.length <= 4);
  assert.equal(
    cache.some(name => name.includes('.tmp-')),
    false
  );
});

void test('a corrupt cached archive is not reused and the authorized retry repairs it', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime();
  await succeeds(root, runtime);
  const cached = path.join(root, 'platform/archives', runtime.cli.sha256 + '.tar.zst');
  const bytes = await fs.readFile(cached);
  bytes[0] ^= 1;
  await fs.writeFile(cached, bytes);
  responseMode = 'unauthorized';
  const invocation = run(root, runtime);
  const failed = await invocation.completed;
  assert.equal(failed.code, 71);
  const failedReports = reportsFor(invocation.allocationId);
  assert.deepEqual(failedReports.map(reportIdentity), [
    { allocationId: invocation.allocationId, code: 'artifact_unauthorized', authenticated: true },
  ]);
  assert.equal(failedReports[0]?.lock, 'acquired');
  // The download failed inside the archive step, before extraction started.
  assert.equal(failedReports[0]?.stage, 'archive');
  assert.equal(
    (await fs.readFile(path.join(root, 'workspace/starts-B'), 'utf8')).split('start').length - 1,
    1
  );
  responseMode = 'normal';
  await succeeds(root, runtime);
  assert.equal(sha256(await fs.readFile(cached)), runtime.cli.sha256);
});

void test('a CLI that exits successfully with the wrong selected version fails its probe', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime();
  runtime.descriptor.cliVersion = '9.9.9';
  await fails(root, runtime, 'cli_probe_failed', 76);
});

void test('a corrupt active release link reports the release stage', async () => {
  const root = await setup();
  await fs.writeFile(path.join(root, 'platform/active'), 'not-a-link');
  const runtime = await fixtureRuntime();
  select(runtime);
  const invocation = run(root, runtime);
  const result = await invocation.completed;
  assert.equal(result.code, 73);
  const releaseReports = reportsFor(invocation.allocationId);
  assert.deepEqual(releaseReports.map(reportIdentity), [
    { allocationId: invocation.allocationId, code: 'artifact_invalid', authenticated: true },
  ]);
  // The previous-release read is its own step, not base compatibility.
  assert.equal(releaseReports[0]?.stage, 'release');
});

void test('a write failure during extraction reports its stage and error code', async () => {
  const root = await setup();
  await fs.mkdir(path.join(root, 'readonly-cli'), { recursive: true });
  const runtime = await fixtureRuntime();
  select(runtime);
  const invocation = run(root, runtime, { readOnlyCli: true });
  const result = await invocation.completed;
  assert.equal(result.code, 74);
  const writeReports = reportsFor(invocation.allocationId);
  assert.deepEqual(writeReports.map(reportIdentity), [
    { allocationId: invocation.allocationId, code: 'install_interrupted', authenticated: true },
  ]);
  // The diagnostic travels on stdout, so a failing filesystem still names the step.
  assert.equal(writeReports[0]?.lock, 'acquired');
  assert.equal(writeReports[0]?.stage, 'extract');
  assert.equal(writeReports[0]?.causeCode, 'EROFS');
});

void test('a first-install alias failure leaves a complete active target for installed aliases', async () => {
  const root = await setup();
  await fs.mkdir(path.join(root, 'platform/kilo-git-credential'));
  const runtime = await fixtureRuntime();
  select(runtime);
  const invocation = run(root, runtime);
  const result = await invocation.completed;
  assert.equal(result.code, 73);
  const linkReports = reportsFor(invocation.allocationId);
  assert.deepEqual(linkReports.map(reportIdentity), [
    { allocationId: invocation.allocationId, code: 'artifact_invalid', authenticated: true },
  ]);
  assert.equal(linkReports[0]?.lock, 'acquired');
  assert.equal(linkReports[0]?.stage, 'link');
  const active = await fs.readlink(path.join(root, 'platform/active'));
  const release = active.replace('/opt/kilo-cloud', path.join(root, 'platform'));
  const control = (await fs.readlink(path.join(release, 'control'))).replace(
    '/opt/kilo-cloud',
    path.join(root, 'platform')
  );
  assert.equal(
    (await fs.stat(path.join(control, 'usr/local/bin/kilocode-control-plane-wrapper.js'))).isFile(),
    true
  );
});

void test('the unprivileged workload identity can execute the installed runtime and helpers but cannot modify them', async () => {
  const root = await setup();
  const runtime = await fixtureRuntime('B', 'B', {
    extraControl: [
      {
        path: GIT_CREDENTIAL_HELPER.realPath.slice(1),
        mode: 0o777,
        bytes: Buffer.from('#!/bin/sh\nprintf cred-ok\n'),
      },
      {
        path: GIT_SIGNING_HELPER.realPath.slice(1),
        mode: 0o775,
        bytes: Buffer.from('#!/bin/sh\nprintf sign-ok\n'),
      },
      {
        path: 'usr/local/bin/github-review-publish-mcp',
        mode: 0o755,
        bytes: Buffer.from('#!/bin/sh\nprintf publish-ok\n'),
      },
      {
        path: 'usr/local/bin/bb',
        mode: 0o755,
        bytes: Buffer.from('#!/bin/sh\nprintf bb-ok\n'),
      },
    ],
  });
  const observed = await succeeds(root, runtime);
  const cli = observed.env.KILO_RUNTIME_CLI_PATH as string;
  const credentialAlias = '/opt/kilo-cloud/kilo-git-credential';
  const signAlias = '/opt/kilo-cloud/kilo-git-sign';
  const publishHelper = '/opt/kilo-cloud/active/control/usr/local/bin/github-review-publish-mcp';
  const bbHelper = '/opt/kilo-cloud/active/control/usr/local/bin/bb';
  const supervisor =
    '/opt/kilo-cloud/active/control/usr/local/bin/kilocode-control-plane-supervisor.sh';

  const asWorkload = (script: string, ...args: string[]) =>
    spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--platform',
        'linux/amd64',
        '--user',
        '10001:10001',
        '--mount',
        `type=bind,src=${path.join(root, 'platform')},dst=/opt/kilo-cloud`,
        '--entrypoint',
        '/bin/sh',
        image,
        '-c',
        script,
        'sh',
        ...args,
      ],
      { encoding: 'utf8' }
    );

  const exec = asWorkload(
    'printf "%s|%s|%s|%s|%s" "$("$1" serve)" "$("$2")" "$("$3")" "$("$4")" "$("$5")" && test -r "$6"',
    cli,
    credentialAlias,
    signAlias,
    publishHelper,
    bbHelper,
    supervisor
  );
  assert.equal(exec.status, 0, exec.stderr);
  assert.equal(exec.stdout.trim(), 'B|cred-ok|sign-ok|publish-ok|bb-ok');

  for (const target of [cli, path.dirname(path.dirname(path.dirname(cli))), supervisor]) {
    const write = asWorkload(
      'chmod 0777 "$1" 2>/dev/null || exit 3; : > "$1.probe" 2>/dev/null && exit 4; exit 0',
      target
    );
    assert.equal(write.status, 3, `uid 10001 must not chmod ${target}`);
  }
  const touch = asWorkload(': >> "$1" 2>/dev/null', cli);
  assert.notEqual(touch.status, 0, 'uid 10001 must not write the CLI');

  const archiveRead = asWorkload(
    'for f in /opt/kilo-cloud/archives/*.tar.zst; do test -r "$f" && exit 1; done; exit 0'
  );
  assert.equal(archiveRead.status, 0, 'uid 10001 must not read cached 0600 archives');

  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const info = await fs.lstat(full);
      assert.equal(info.uid, 0, full);
      if (!entry.isSymbolicLink()) {
        assert.equal(info.mode & 0o022, 0, `${full} must not be group/world-writable`);
      }
      if (entry.isDirectory()) await walk(full);
    }
  };
  for (const sub of ['cli', 'control', 'releases']) {
    await walk(path.join(root, 'platform', sub));
  }
  const hostCliDir = path.join(
    root,
    'platform',
    path.relative('/opt/kilo-cloud', path.dirname(path.dirname(path.dirname(cli))))
  );
  assert.equal((await fs.stat(hostCliDir)).mode & 0o777, 0o755);
});

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { readRuntimeLocalStateVars } from '../../../services/cloud-agent-next/scripts/runtime-local-bundle';
import { startBoundaryMocks, type BoundaryMocks } from './mocks';
import {
  assertOwnsRoot,
  DescriptorOwnershipError,
  planIsolatedEnvironment,
  readOwnedConnectionDescriptor,
  releaseMissingRootLease,
  releasePortOffsetLease,
  writeConnectionDescriptor,
  writeIsolatedPlanFiles,
  type ConnectionDescriptor,
  type IsolatedEnvironmentPlan,
} from './plan';
import {
  buildComposeEnv,
  buildInstanceEnv,
  buildToolEnv,
  buildUtsVarOverrides,
  renderCloudAgentNextConfig,
  writeCloudAgentNextConfig,
  writeRenderedFiles,
} from './render';

const DEFAULT_READY_TIMEOUT_MS = 240_000;

type RunningService = {
  name: string;
  port: number;
  origin: string;
  logPath: string;
  child: ChildProcess;
  spawnError?: Error;
};

export type RunningIsolatedEnvironment = {
  plan: IsolatedEnvironmentPlan;
  mocks: BoundaryMocks;
  env: Record<string, string>;
  services: Map<string, RunningService>;
  stop(): Promise<void>;
};

const runtimeRecord = z.object({
  dockerStarted: z.boolean(),
  processes: z.array(
    z.object({
      pid: z.number().int().min(2),
      port: z.number().int().min(1).max(65535),
      startedAt: z.string().min(1),
    })
  ),
});
type RuntimeRecord = z.infer<typeof runtimeRecord>;

function runSync(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number }
): void {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} failed: ${result.status ?? result.signal}`);
  }
}

function waitForCommandSuccess(
  command: string,
  args: string[],
  timeoutMs: number,
  label: string
): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = spawnSync(command, args, {
      env: buildToolEnv(),
      encoding: 'utf8',
      timeout: 5000,
    });
    if (result.status === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}: ${result.stderr || result.stdout}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  }
}

function waitForTcp(port: number, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      const done = (ok: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        if (ok) {
          resolve();
        } else if (Date.now() > deadline) {
          reject(new Error(`Timed out waiting for ${label} on port ${port}`));
        } else {
          setTimeout(attempt, 150);
        }
      };
      socket.setTimeout(1000, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    };
    attempt();
  });
}

export async function probeHttp(
  url: string,
  options: { expectStatus?: readonly number[] } = {}
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    });
    await response.body?.cancel();
    return options.expectStatus?.includes(response.status) ?? response.status < 500;
  } catch {
    return false;
  }
}

async function waitForHttp(
  url: string,
  label: string,
  running: () => RunningService | undefined,
  timeoutMs: number,
  options: { expectStatus?: readonly number[] } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const service = running();
    if (service?.spawnError) throw service.spawnError;
    if (service && (service.child.exitCode !== null || service.child.signalCode !== null)) {
      throw new Error(
        `${label} exited before readiness: ${service.child.exitCode ?? service.child.signalCode}`
      );
    }
    if (await probeHttp(url, options)) return;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label} at ${url}`);
    }
    await delay(250);
  }
}

export function startLongRunning(input: {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  logPath: string;
  port: number;
  origin: string;
}): RunningService {
  mkdirSync(dirname(input.logPath), { recursive: true, mode: 0o700 });
  const log = openSync(input.logPath, 'a', 0o600);
  try {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', log, log],
      detached: true,
    });
    const { name, port, origin, logPath } = input;
    const service: RunningService = { name, port, origin, logPath, child };
    child.once('error', error => {
      service.spawnError = error;
    });
    return service;
  } finally {
    closeSync(log);
  }
}

// Next writes both tsconfig.json and next-env.d.ts in its project directory, even with a custom distDir.
export function prepareNextApp(
  plan: Pick<IsolatedEnvironmentPlan, 'stateRoot' | 'worktreeRoot'>,
  app: 'web' | 'ai-gateway'
): string {
  const source = join(plan.worktreeRoot, 'apps', app);
  const directory = join(plan.stateRoot, 'apps', app);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  copyFileSync(join(source, 'tsconfig.json'), join(directory, 'tsconfig.json'));
  if (app === 'web') symlinkSync(join(source, '.env'), join(directory, '.env'));
  // Turbopack resolves symlinked src/app routes back to the shared project's type files.
  cpSync(join(source, 'src'), join(directory, 'src'), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
  });
  for (const file of [
    'public',
    'node_modules',
    'package.json',
    'next.config.mjs',
    'ai-gateway-rewrites.mjs',
    'foreign-rsc-rewrite.mjs',
    'postcss.config.mjs',
    'mdx-components.tsx',
    'sentry.edge.config.ts',
  ]) {
    const path = join(source, file);
    if (existsSync(path)) symlinkSync(path, join(directory, file));
  }
  for (const name of ['packages', 'services', 'config']) {
    const path = join(plan.stateRoot, name);
    if (!existsSync(path)) symlinkSync(join(plan.worktreeRoot, name), path);
  }
  return directory;
}

function nextBinary(worktreeRoot: string, app: 'web' | 'ai-gateway'): string {
  const appBinary = join(worktreeRoot, 'apps', app, 'node_modules', '.bin', 'next');
  if (existsSync(appBinary)) return appBinary;
  const rootBinary = join(worktreeRoot, 'node_modules', '.bin', 'next');
  if (existsSync(rootBinary)) return rootBinary;
  throw new Error(`Could not find the Next.js binary for apps/${app}`);
}

function wranglerBinary(worktreeRoot: string, serviceDir: string): string {
  const local = join(worktreeRoot, serviceDir, 'node_modules', '.bin', 'wrangler');
  if (existsSync(local)) return local;
  throw new Error(`Could not find the Wrangler binary for ${serviceDir}`);
}

type Stack = Pick<ConnectionDescriptor, 'instanceId' | 'root' | 'worktreeRoot' | 'names' | 'ports'>;

function writeComposeEnvFile(plan: Stack): string {
  const path = join(plan.root, 'compose.env');
  const env = buildComposeEnv(plan);
  writeFileSync(
    path,
    `${Object.entries(env)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join('\n')}\n`,
    { mode: 0o600, flag: 'wx' }
  );
  return path;
}

function composeArgs(plan: Stack, composeEnvPath: string): string[] {
  return [
    'compose',
    '-p',
    plan.names.composeProject,
    '--env-file',
    composeEnvPath,
    '-f',
    join(plan.worktreeRoot, 'dev', 'docker-compose.yml'),
  ];
}

function listContainers(filter: string, format: string): string[] {
  const output = execFileSync('docker', ['ps', '-a', '--filter', filter, '--format', format], {
    env: buildToolEnv(),
    encoding: 'utf8',
    timeout: 15_000,
  });
  return output.trim().split('\n').filter(Boolean);
}

function projectContainers(plan: Stack): string[] {
  return listContainers(
    `label=com.docker.compose.project=${plan.names.composeProject}`,
    '{{.Names}}'
  );
}

export function composeDown(plan: Stack): void {
  const { postgres, redis, redisHttp, localKms } = plan.names.containers;
  const expected = new Set([postgres, redis, redisHttp, localKms]);
  if (projectContainers(plan).some(name => !expected.has(name))) {
    throw new Error(`Unexpected container in Compose project ${plan.names.composeProject}`);
  }
  const path = join(plan.root, 'compose.env');
  if (!existsSync(path)) writeComposeEnvFile(plan);
  runSync('docker', [...composeArgs(plan, path), 'down', '-v'], {
    cwd: plan.worktreeRoot,
    env: { ...buildToolEnv(), ...buildComposeEnv(plan) },
    timeoutMs: 120_000,
  });
  if (projectContainers(plan).length !== 0) {
    throw new Error(`Compose project ${plan.names.composeProject} still has containers`);
  }
}

function removeIdentityContainer(plan: Stack): void {
  const [container] = listContainers(
    `name=^/${plan.names.containers.identityDb}$`,
    '{{.ID}} {{.Label "kilo.isolated.instance"}}'
  );
  if (!container) return;
  const [id, label] = container.split(' ');
  if (label !== plan.instanceId) {
    throw new Error(
      `Refusing to remove ${plan.names.containers.identityDb}: container label does not match ${plan.instanceId}`
    );
  }
  runSync('docker', ['rm', '-fv', id], {
    cwd: plan.worktreeRoot,
    env: buildToolEnv(),
    timeoutMs: 60_000,
  });
}

function processGroups(): Map<number, Map<number, string>> {
  const output = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat=,lstart='], {
    env: { ...buildToolEnv(), LC_ALL: 'C' },
    encoding: 'utf8',
    timeout: 5000,
  });
  const groups = new Map<number, Map<number, string>>();
  for (const row of output.trim().split('\n')) {
    const [pid, groupId, status, ...started] = row.trim().split(/\s+/);
    if (status?.startsWith('Z')) continue;
    const group = groups.get(Number(groupId)) ?? new Map<number, string>();
    group.set(Number(pid), started.join(' '));
    groups.set(Number(groupId), group);
  }
  if (![...groups.values()].some(group => group.has(process.pid))) {
    throw new Error('Cannot verify the local process table');
  }
  return groups;
}

function writePidRecords(root: string, record: RuntimeRecord): void {
  const path = join(root, 'pids.json');
  writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

export function recordService(root: string, record: RuntimeRecord, service: RunningService): void {
  const pid = service.child.pid;
  if (pid === undefined) throw new Error(`Failed to spawn ${service.name}`);
  try {
    const startedAt = processGroups().get(pid)?.get(pid);
    if (!startedAt) throw new Error(`Cannot identify the ${service.name} process group`);
    record.processes.push({ pid, port: service.port, startedAt });
    writePidRecords(root, record);
  } catch (error) {
    signalGroup(pid, 'SIGKILL');
    throw error;
  }
}

function procSocketsForPort(procRoot: string, port: number): Set<string> {
  const sockets = new Set<string>();
  for (const table of ['tcp', 'tcp6']) {
    const path = join(procRoot, 'net', table);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === '0A' && Number.parseInt(fields[1].split(':')[1], 16) === port) {
        sockets.add(`socket:[${fields[9]}]`);
      }
    }
  }
  return sockets;
}

export function procGroupOwnsListener(
  procRoot: string,
  group: Map<number, string>,
  port: number
): boolean {
  const sockets = procSocketsForPort(procRoot, port);
  for (const pid of group.keys()) {
    const dir = join(procRoot, String(pid), 'fd');
    let descriptors: string[];
    try {
      descriptors = readdirSync(dir);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    for (const fd of descriptors) {
      try {
        if (sockets.has(readlinkSync(join(dir, fd)))) return true;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
  }
  return false;
}

function groupOwnsListener(group: Map<number, string>, port: number): boolean {
  const listeners = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    env: buildToolEnv(),
    encoding: 'utf8',
    timeout: 5000,
  });
  if (listeners.status === 1) return false;
  if (listeners.status === 0) {
    return listeners.stdout
      .trim()
      .split(/\s+/)
      .some(pid => group.has(Number(pid)));
  }
  if (
    process.platform !== 'linux' ||
    !listeners.error ||
    !('code' in listeners.error) ||
    listeners.error.code !== 'ENOENT'
  ) {
    throw (
      listeners.error ??
      new Error(`Listener lookup failed for port ${port}: ${listeners.status ?? listeners.signal}`)
    );
  }
  return procGroupOwnsListener('/proc', group, port);
}

export async function stopServiceGroups(record: RuntimeRecord, graceMs = 8000): Promise<void> {
  if (!record.processes.length) return;
  const groups = processGroups();
  const failures: unknown[] = [];
  let owned = record.processes.filter(({ pid, port, startedAt }) => {
    try {
      const group = groups.get(pid);
      if (!group) return false;
      if (group.has(process.pid)) throw new Error('Refusing to stop the current process group');
      if (group.has(pid)) {
        if (group.get(pid) !== startedAt) throw new Error(`Process group ${pid} was reused`);
      } else if (!groupOwnsListener(group, port)) {
        throw new Error(`Cannot verify the listener for process group ${pid}`);
      }
      return true;
    } catch (error) {
      failures.push(error);
      return false;
    }
  });
  for (const [signal, timeout] of [
    ['SIGTERM', graceMs],
    ['SIGKILL', 2000],
  ] as const) {
    if (!owned.length) break;
    for (const { pid } of owned) {
      try {
        signalGroup(pid, signal);
      } catch (error) {
        failures.push(error);
      }
    }
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const current = processGroups();
      owned = owned.filter(({ pid, startedAt }) => {
        const leader = current.get(pid)?.get(pid);
        if (leader && leader !== startedAt) {
          failures.push(new Error(`Process group ${pid} was reused`));
          return false;
        }
        return current.has(pid);
      });
      if (!owned.length) break;
      await delay(100);
    }
  }
  if (owned.length)
    failures.push(new Error('Isolated service processes are still running after SIGKILL'));
  if (failures.length) throw new AggregateError(failures, 'Failed to stop isolated service groups');
}

type CleanupInput = { worktreeRoot: string; root: string; instanceId: string; ownerToken: string };

async function teardown(
  input: CleanupInput,
  live?: { descriptor: ConnectionDescriptor; runtime: RuntimeRecord; mocks?: BoundaryMocks }
): Promise<void> {
  const owner = { ...input, worktreeRoot: resolve(input.worktreeRoot) };
  const ownership = assertOwnsRoot(owner);
  const { worktreeRoot, root, instanceId } = owner;
  const { portOffset } = ownership;
  let release = true;
  try {
    const { descriptor, runtime, mocks } = live ?? recoverInstance(owner);
    const steps: Array<() => void | Promise<void>> = [() => stopServiceGroups(runtime)];
    if (mocks) steps.push(() => mocks.close());
    if (runtime.dockerStarted) {
      steps.push(
        () => composeDown(descriptor),
        () => removeIdentityContainer(descriptor)
      );
    }
    const failures: unknown[] = [];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, `Failed to clean up ${instanceId}`);
  } catch (error) {
    // A conflicting descriptor is not evidence of an interrupted write by this owner.
    if (error instanceof DescriptorOwnershipError) release = false;
    throw error;
  } finally {
    if (release)
      releasePortOffsetLease({
        worktreeRoot,
        root,
        instanceId,
        portOffset,
        descriptor: ownership,
        leasePath: join(
          worktreeRoot,
          '.wrangler',
          'isolated',
          'leases',
          `offset-${portOffset}.json`
        ),
      });
  }
  assertOwnsRoot(owner);
  rmSync(root, { recursive: true });
}

export async function startIsolatedEnvironment(input: {
  worktreeRoot: string;
  root?: string;
  label?: string;
  bundleDir: string;
  portOffset?: number;
  instanceId?: string;
  readyTimeoutMs?: number;
  onProgress?: (message: string) => void;
}): Promise<RunningIsolatedEnvironment> {
  const readyTimeoutMs = input.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const progress = input.onProgress ?? (() => undefined);
  const plan = await planIsolatedEnvironment({
    worktreeRoot: input.worktreeRoot,
    root: input.root,
    label: input.label,
    bundleDir: input.bundleDir,
    portOffset: input.portOffset,
    instanceId: input.instanceId,
  });
  const services = new Map<string, RunningService>();
  const runtime: RuntimeRecord = { dockerStarted: false, processes: [] };
  const owner = {
    worktreeRoot: plan.worktreeRoot,
    root: plan.root,
    instanceId: plan.instanceId,
    ownerToken: plan.secrets.ownershipToken,
  };
  let mocks: BoundaryMocks | undefined;
  const certsDir = join(plan.root, 'certs');
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= teardown(owner, { descriptor: plan.descriptor, runtime, mocks }).catch(error => {
      stopping = undefined;
      throw error;
    });
    return stopping;
  };

  try {
    progress(`planning ${plan.instanceId} root=${plan.root} offset=${plan.portOffset}`);
    writeIsolatedPlanFiles(plan);
  } catch (error) {
    releasePortOffsetLease(plan);
    throw error;
  }
  try {
    writePidRecords(plan.root, runtime);
    writeConnectionDescriptor(plan);
    writeRenderedFiles(plan);
    mkdirSync(certsDir, { recursive: true, mode: 0o700 });
    const openssl = (args: string[]) => {
      const result = spawnSync('openssl', args, { env: buildToolEnv(), encoding: 'utf8' });
      if (result.status !== 0) {
        throw new Error(`openssl failed: ${result.stderr || result.stdout}`);
      }
    };
    const caKey = join(certsDir, 'ca.key');
    const caCert = join(certsDir, 'ca.pem');
    const leafKey = join(certsDir, 'stytch.key');
    const leafCsr = join(certsDir, 'stytch.csr');
    const leafCert = join(certsDir, 'stytch.pem');
    openssl([
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      caKey,
      '-out',
      caCert,
      '-subj',
      '/CN=Kilo Isolated Local CA',
      '-days',
      '2',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ]);
    openssl([
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      leafKey,
      '-out',
      leafCsr,
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ]);
    openssl([
      'x509',
      '-req',
      '-in',
      leafCsr,
      '-CA',
      caCert,
      '-CAkey',
      caKey,
      '-CAcreateserial',
      '-out',
      leafCert,
      '-days',
      '2',
      '-copy_extensions',
      'copy',
    ]);
    mocks = await startBoundaryMocks({
      ports: {
        mailgun: plan.ports.mailgun,
        turnstile: plan.ports.turnstile,
        stytch: plan.ports.stytch,
        stripe: plan.ports.stripe,
      },
      apiToken: plan.secrets.mockApiToken,
      stripeWebhookSecret: plan.secrets.stripeWebhookSecret,
      stytchTls: { key: readFileSync(leafKey, 'utf8'), cert: readFileSync(leafCert, 'utf8') },
    });
    const env = buildInstanceEnv(plan, mocks);
    env.NODE_EXTRA_CA_CERTS = caCert;
    const composeEnv = buildComposeEnv(plan);
    const composeEnvPath = writeComposeEnvFile(plan);

    progress('starting compose infrastructure');
    if (
      projectContainers(plan).length !== 0 ||
      listContainers(`name=^/${plan.names.containers.identityDb}$`, '{{.ID}}').length !== 0
    ) {
      throw new Error(`Docker resources for ${plan.instanceId} already exist`);
    }
    runtime.dockerStarted = true;
    writePidRecords(plan.root, runtime);
    runSync(
      'docker',
      [
        ...composeArgs(plan, composeEnvPath),
        'up',
        '-d',
        'postgres',
        'redis',
        'redis-http',
        'local-kms',
      ],
      { cwd: plan.worktreeRoot, env: { ...buildToolEnv(), ...composeEnv } }
    );
    await Promise.all([
      waitForTcp(plan.ports.postgres, 60_000, 'postgres'),
      waitForTcp(plan.ports.redis, 60_000, 'redis'),
    ]);

    waitForCommandSuccess(
      'docker',
      ['exec', plan.names.containers.postgres, 'pg_isready', '-U', 'postgres'],
      60_000,
      'postgres readiness'
    );

    progress('migrating Cloud database');
    runSync(process.execPath, ['--import', 'tsx', 'scripts/isolated-migrate-cloud.ts'], {
      cwd: join(plan.worktreeRoot, 'apps', 'web'),
      env,
    });

    progress('seeding isolated reference data');
    const seedRoot = join(plan.root, 'seed');
    mkdirSync(seedRoot, { recursive: true, mode: 0o700 });
    runSync(
      process.execPath,
      [
        join(plan.worktreeRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        join(plan.worktreeRoot, 'dev', 'seed', 'index.ts'),
        'cloud-agent:billing-skus',
        '--json',
      ],
      { cwd: seedRoot, env }
    );

    progress('starting identity database');
    runSync('bash', ['dev/local/auth/identity-db.sh'], { cwd: plan.worktreeRoot, env });
    await waitForTcp(plan.ports.identityDb, 60_000, 'identity database');

    progress('importing runtime bundle');
    runSync(
      'pnpm',
      [
        'exec',
        'tsx',
        'services/cloud-agent-next/scripts/runtime-local-bundle.ts',
        'import',
        '--bundle',
        plan.bundle.dir,
        '--state-root',
        plan.runtimeStateRoot,
      ],
      { cwd: plan.worktreeRoot, env }
    );
    const runtimeVars = await readRuntimeLocalStateVars({
      packageRoot: join(plan.worktreeRoot, 'services', 'cloud-agent-next'),
      stateRoot: plan.runtimeStateRoot,
    });

    const startWorker = (input: {
      name: string;
      dir: string;
      port: number;
      originName: string;
      extraEnv?: Record<string, string>;
    }) => {
      const port = input.port;
      const origin = plan.origins[input.originName];
      if (origin === undefined) throw new Error(`Unknown origin ${input.originName}`);
      const service = startLongRunning({
        name: input.name,
        command: process.execPath,
        args: [
          '--import',
          'tsx',
          '../../dev/local/auth/worker.ts',
          '--port',
          String(port),
          '--inspector-port',
          String(port + 10000),
          '--ip',
          '127.0.0.1',
        ],
        cwd: join(plan.worktreeRoot, input.dir),
        env: { ...env, ...input.extraEnv },
        logPath: join(plan.logsDir, `${input.name}.log`),
        port,
        origin,
      });
      recordService(plan.root, runtime, service);
      services.set(input.name, service);
      return service;
    };

    const startNodeService = (input: {
      name: string;
      cwd: string;
      command: string;
      args: string[];
      port: number;
      originName: string;
      extraEnv?: Record<string, string>;
    }) => {
      const origin = plan.origins[input.originName];
      if (origin === undefined) throw new Error(`Unknown origin ${input.originName}`);
      const service = startLongRunning({
        name: input.name,
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        env: { ...env, ...input.extraEnv },
        logPath: join(plan.logsDir, `${input.name}.log`),
        port: input.port,
        origin,
      });
      recordService(plan.root, runtime, service);
      services.set(input.name, service);
      return service;
    };

    progress('starting local secret manager');
    startNodeService({
      name: 'local-secret-manager',
      cwd: plan.worktreeRoot,
      command: process.execPath,
      args: ['--import', 'tsx', 'dev/local/auth/manager.ts'],
      port: plan.ports.localSecretManager,
      originName: 'localSecretManager',
    });
    await waitForHttp(
      `${plan.origins.localSecretManager}/health`,
      'local secret manager',
      () => services.get('local-secret-manager'),
      readyTimeoutMs,
      { expectStatus: [200] }
    );

    progress('starting STS');
    startWorker({ name: 'sts', dir: 'services/sts', port: plan.ports.sts, originName: 'sts' });
    await waitForHttp(
      `${plan.origins.sts}/.well-known/jwks.json`,
      'sts',
      () => services.get('sts'),
      readyTimeoutMs,
      { expectStatus: [200] }
    );

    progress('starting UTS feed and UTS');
    startWorker({
      name: 'uts-feed',
      dir: 'services/uts-feed',
      port: plan.ports.utsFeed,
      originName: 'utsFeed',
    });
    await waitForHttp(
      `${plan.origins.utsFeed}/`,
      'uts-feed',
      () => services.get('uts-feed'),
      readyTimeoutMs
    );
    startWorker({
      name: 'uts',
      dir: 'services/uts',
      port: plan.ports.uts,
      originName: 'uts',
      extraEnv: { KILO_DEV_VAR_OVERRIDES: JSON.stringify(buildUtsVarOverrides(mocks)) },
    });
    await waitForHttp(
      `${plan.origins.uts}/.well-known/openid-configuration`,
      'uts',
      () => services.get('uts'),
      readyTimeoutMs,
      { expectStatus: [200] }
    );

    const workerStarts: Array<{ name: string; dir: string; port: number; originName: string }> = [
      {
        name: 'session-ingest',
        dir: 'services/session-ingest',
        port: plan.ports.sessionIngest,
        originName: 'sessionIngest',
      },
      {
        name: 'session-sync',
        dir: 'services/session-sync',
        port: plan.ports.sessionSync,
        originName: 'sessionSync',
      },
      {
        name: 'notifications',
        dir: 'services/notifications',
        port: plan.ports.notifications,
        originName: 'notifications',
      },
      {
        name: 'git-token-service',
        dir: 'services/git-token-service',
        port: plan.ports.gitTokenService,
        originName: 'gitTokenService',
      },
      {
        name: 'container-usage-meter',
        dir: 'services/container-usage-meter',
        port: plan.ports.containerUsageMeter,
        originName: 'containerUsageMeter',
      },
      {
        name: 'event-service',
        dir: 'services/event-service',
        port: plan.ports.eventService,
        originName: 'eventService',
      },
    ];
    for (const worker of workerStarts) {
      progress(`starting ${worker.name}`);
      startWorker({
        ...worker,
        ...(worker.name === 'container-usage-meter'
          ? {
              extraEnv: {
                KILO_DEV_VAR_OVERRIDES: JSON.stringify({
                  CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: '*',
                }),
              },
            }
          : {}),
      });
      await waitForHttp(
        `${plan.origins[worker.originName]}/`,
        worker.name,
        () => services.get(worker.name),
        readyTimeoutMs
      );
    }

    progress('starting fake LLM');
    startNodeService({
      name: 'fake-llm',
      cwd: join(plan.worktreeRoot, 'services/cloud-agent-next/test/e2e'),
      command: process.execPath,
      args: ['--import', 'tsx', 'fake-llm-server.ts'],
      port: plan.ports.fakeLlm,
      originName: 'fakeLlm',
      extraEnv: { LOCAL_DEV_STS: 'true', PORT: String(plan.ports.fakeLlm) },
    });
    await waitForHttp(
      `${plan.origins.fakeLlm}/`,
      'fake-llm',
      () => services.get('fake-llm'),
      readyTimeoutMs
    );

    progress('starting Cloud Agent Next');
    const cloudConfig = renderCloudAgentNextConfig(plan, runtimeVars);
    const { configPath, varsPath } = writeCloudAgentNextConfig(plan, cloudConfig);
    startNodeService({
      name: 'cloud-agent-next',
      cwd: join(plan.worktreeRoot, 'services/cloud-agent-next'),
      command: wranglerBinary(plan.worktreeRoot, 'services/cloud-agent-next'),
      args: [
        'dev',
        '--local',
        '--config',
        configPath,
        '--env-file',
        varsPath,
        '--persist-to',
        plan.runtimeStateRoot,
        '--ip',
        '127.0.0.1',
        '--port',
        String(plan.ports.cloudAgentNext),
      ],
      port: plan.ports.cloudAgentNext,
      originName: 'cloudAgentNext',
      extraEnv: { WRANGLER_REGISTRY_PATH: plan.registryPath, WRANGLER_COMMAND: 'dev' },
    });
    await waitForHttp(
      `${plan.origins.cloudAgentNext}/`,
      'cloud-agent-next',
      () => services.get('cloud-agent-next'),
      readyTimeoutMs
    );

    progress('starting web app');
    startNodeService({
      name: 'web',
      cwd: prepareNextApp(plan, 'web'),
      command: nextBinary(plan.worktreeRoot, 'web'),
      args: ['dev', '-H', '127.0.0.1', '-p', String(plan.ports.web)],
      port: plan.ports.web,
      originName: 'web',
      extraEnv: {
        NODE_ENV: 'development',
        PORT: String(plan.ports.web),
        STS_LOCAL_IDENTITY_FILE: join(plan.authDir, 'web.identity'),
        STS_LOCAL_WORKLOAD: 'web',
      },
    });
    await waitForHttp(
      `${plan.origins.web}/api/auth/providers`,
      'web',
      () => services.get('web'),
      readyTimeoutMs
    );

    progress('starting AI gateway');
    startNodeService({
      name: 'ai-gateway',
      cwd: prepareNextApp(plan, 'ai-gateway'),
      command: nextBinary(plan.worktreeRoot, 'ai-gateway'),
      args: ['dev', '-H', '127.0.0.1', '-p', String(plan.ports.aiGateway)],
      port: plan.ports.aiGateway,
      originName: 'aiGateway',
      extraEnv: {
        NODE_ENV: 'development',
        AI_GATEWAY_PORT: String(plan.ports.aiGateway),
        AI_GATEWAY_WEB_PORT: String(plan.ports.web),
        STS_LOCAL_IDENTITY_FILE: join(plan.authDir, 'ai-gateway.identity'),
        STS_LOCAL_WORKLOAD: 'ai-gateway',
      },
    });
    await waitForHttp(
      `${plan.origins.aiGateway}/`,
      'ai-gateway',
      () => services.get('ai-gateway'),
      readyTimeoutMs
    );

    progress(`ready ${plan.instanceId}`);

    return { plan, mocks, env, services, stop };
  } catch (error) {
    try {
      await stop();
    } catch (stopError) {
      throw new AggregateError(
        [error, stopError],
        `Startup and cleanup failed for ${plan.instanceId}`
      );
    }
    throw error;
  }
}

function recoverInstance(input: CleanupInput) {
  const descriptor = readOwnedConnectionDescriptor(input);
  const runtime = runtimeRecord.parse(
    JSON.parse(readFileSync(join(input.root, 'pids.json'), 'utf8'))
  );
  if (runtime.processes.some(({ port }) => !Object.values(descriptor.ports).includes(port))) {
    throw new Error('Recorded process does not belong to this instance');
  }
  return { descriptor, runtime, mocks: undefined };
}

export async function cleanupIsolatedInstance(input: CleanupInput): Promise<void> {
  const owner = { ...input, worktreeRoot: resolve(input.worktreeRoot) };
  if (!existsSync(owner.root)) {
    releaseMissingRootLease(owner);
    return;
  }
  await teardown(owner);
}

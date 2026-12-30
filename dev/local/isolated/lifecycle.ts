import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { readRuntimeLocalStateVars } from '../../../services/cloud-agent-next/scripts/runtime-local-bundle';
import { startBoundaryMocks, type BoundaryMocks } from './mocks';
import {
  assertOwnsRoot,
  planIsolatedEnvironment,
  readConnectionDescriptor,
  releasePortOffsetLease,
  writeConnectionDescriptor,
  writeIsolatedPlanFiles,
  type IsolatedEnvironmentPlan,
} from './plan';
import {
  buildComposeEnv,
  buildInstanceEnv,
  buildUtsVarOverrides,
  nextDistDir,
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
  tail: () => string;
  exited: () => boolean;
  exitCode: () => number | null;
};

export type RunningIsolatedEnvironment = {
  plan: IsolatedEnvironmentPlan;
  mocks: BoundaryMocks;
  env: Record<string, string>;
  services: Map<string, RunningService>;
  stop(): Promise<void>;
};

type PidRecord = { name: string; pid: number; port: number };

function runSync(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number }
): void {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    const tail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.slice(-2000);
    throw new Error(
      `Command failed (${command} ${args.join(' ')}), exit ${result.status ?? 'signal'}: ${tail}`
    );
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
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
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

async function probeHttp(
  url: string,
  options: { expectStatus?: readonly number[]; anyUnder500?: boolean } = {}
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    });
    if (options.expectStatus !== undefined) return options.expectStatus.includes(response.status);
    return options.anyUnder500 === true ? response.status < 500 : true;
  } catch {
    return false;
  }
}

async function waitForHttp(
  url: string,
  label: string,
  running: () => RunningService | undefined,
  timeoutMs: number,
  options: { expectStatus?: readonly number[]; anyUnder500?: boolean } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const service = running();
    if (service?.exited()) {
      throw new Error(
        `${label} exited before readiness (exit ${service.exitCode() ?? 'signal'}): ${service.tail()}`
      );
    }
    if (await probeHttp(url, options)) return;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${label} at ${url}${service ? `: ${service.tail()}` : ''}`
      );
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

function startLongRunning(input: {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  logPath: string;
  port: number;
  origin: string;
}): RunningService {
  mkdirSync(join(input.logPath, '..'), { recursive: true, mode: 0o700 });
  const log = createWriteStream(input.logPath, { flags: 'a', mode: 0o600 });
  const child = spawn(input.command, input.args, {
    cwd: input.cwd,
    env: { ...process.env, ...input.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let buffer = '';
  let hasExited = false;
  let code: number | null = null;
  const record = (chunk: Buffer) => {
    log.write(chunk);
    buffer = `${buffer}${chunk.toString('utf8')}`.slice(-4000);
  };
  child.stdout?.on('data', record);
  child.stderr?.on('data', record);
  child.once('exit', exitCode => {
    hasExited = true;
    code = exitCode;
  });
  child.once('error', error => {
    record(Buffer.from(`spawn error: ${error.message}\n`));
    hasExited = true;
  });
  return {
    name: input.name,
    port: input.port,
    origin: input.origin,
    logPath: input.logPath,
    child,
    tail: () => buffer,
    exited: () => hasExited,
    exitCode: () => code,
  };
}

function signalService(service: RunningService, signal: NodeJS.Signals): void {
  const pid = service.child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else service.child.kill(signal);
  } catch {
    try {
      service.child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

async function stopServices(services: Map<string, RunningService>): Promise<void> {
  const list = [...services.values()].reverse();
  for (const service of list) {
    if (!service.exited()) signalService(service, 'SIGTERM');
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && list.some(service => !service.exited())) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  for (const service of list) {
    if (!service.exited()) signalService(service, 'SIGKILL');
  }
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

function writeComposeEnvFile(plan: IsolatedEnvironmentPlan): string {
  const path = join(plan.root, 'compose.env');
  const env = buildComposeEnv(plan);
  writeFileSync(
    path,
    `${Object.entries(env)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join('\n')}\n`,
    { mode: 0o600 }
  );
  return path;
}

function composeArgs(plan: IsolatedEnvironmentPlan, composeEnvPath: string): string[] {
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

function dockerContainerExists(name: string): boolean {
  const result = spawnSync('docker', ['inspect', name], { encoding: 'utf8' });
  return result.status === 0;
}

function composeDown(plan: IsolatedEnvironmentPlan, composeEnvPath: string): void {
  if (!existsSync(composeEnvPath)) return;
  spawnSync('docker', [...composeArgs(plan, composeEnvPath), 'down', '-v', '--remove-orphans'], {
    cwd: plan.worktreeRoot,
    encoding: 'utf8',
    timeout: 120_000,
  });
}

function removeIdentityContainer(plan: IsolatedEnvironmentPlan): void {
  if (!dockerContainerExists(plan.names.containers.identityDb)) return;
  const inspect = spawnSync(
    'docker',
    [
      'inspect',
      '--format',
      '{{index .Config.Labels "kilo.isolated.instance"}}',
      plan.names.containers.identityDb,
    ],
    { encoding: 'utf8' }
  );
  const label = (inspect.stdout ?? '').trim();
  if (label !== plan.instanceId) {
    throw new Error(
      `Refusing to remove ${plan.names.containers.identityDb}: container label does not match ${plan.instanceId}`
    );
  }
  const removed = spawnSync('docker', ['rm', '-f', plan.names.containers.identityDb], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (removed.status !== 0) {
    throw new Error(`Failed to remove identity database container: ${removed.stderr}`);
  }
}

function listeningPid(port: number): number | undefined {
  const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8',
  });
  if (result.status !== 0 && result.status !== 1) return undefined;
  const pid = Number((result.stdout ?? '').trim().split('\n')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function writePidRecords(
  plan: IsolatedEnvironmentPlan,
  services: Map<string, RunningService>
): void {
  const records: PidRecord[] = [...services.values()].flatMap(service =>
    service.child.pid === undefined
      ? []
      : [{ name: service.name, pid: service.child.pid, port: service.port }]
  );
  writeFileSync(
    join(plan.root, 'pids.json'),
    `${JSON.stringify({ processes: records }, null, 2)}\n`,
    {
      mode: 0o600,
    }
  );
}

function killRecordedProcesses(plan: IsolatedEnvironmentPlan): void {
  const path = join(plan.root, 'pids.json');
  if (!existsSync(path)) return;
  let records: PidRecord[] = [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { processes?: PidRecord[] };
    records = Array.isArray(parsed.processes) ? parsed.processes : [];
  } catch {
    return;
  }
  for (const record of records.reverse()) {
    const current = listeningPid(record.port);
    if (current !== record.pid) continue;
    try {
      if (process.platform !== 'win32') process.kill(-record.pid, 'SIGTERM');
      else process.kill(record.pid, 'SIGTERM');
    } catch {
      // Process already exited.
    }
  }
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
  let mocks: BoundaryMocks | undefined;
  const certsDir = join(plan.root, 'certs');
  const composeEnvPath = join(plan.root, 'compose.env');
  let stopped = false;
  const nextManagedFiles = [
    'apps/web/tsconfig.json',
    'apps/web/next-env.d.ts',
    'apps/ai-gateway/tsconfig.json',
    'apps/ai-gateway/next-env.d.ts',
  ].map(relativePath => ({
    path: join(plan.worktreeRoot, relativePath),
    original: existsSync(join(plan.worktreeRoot, relativePath))
      ? readFileSync(join(plan.worktreeRoot, relativePath), 'utf8')
      : undefined,
  }));
  const restoreNextManagedFiles = () => {
    for (const file of nextManagedFiles) {
      if (file.original === undefined) {
        if (existsSync(file.path)) rmSync(file.path, { force: true });
      } else {
        writeFileSync(file.path, file.original);
      }
    }
  };

  const stopOwned = async (removeRoot: boolean) => {
    if (stopped) return;
    if (existsSync(plan.root))
      assertOwnsRoot({
        root: plan.root,
        instanceId: plan.instanceId,
        ownerToken: plan.secrets.ownershipToken,
      });
    stopped = true;
    await stopServices(services);
    await mocks?.close().catch(() => undefined);
    composeDown(plan, composeEnvPath);
    removeIdentityContainer(plan);
    restoreNextManagedFiles();
    if (removeRoot && existsSync(plan.root)) rmSync(plan.root, { recursive: true, force: true });
    releasePortOffsetLease(plan);
  };

  try {
    progress(`planning ${plan.instanceId} root=${plan.root} offset=${plan.portOffset}`);
    writeIsolatedPlanFiles(plan);
    writeRenderedFiles(plan);
    mkdirSync(certsDir, { recursive: true, mode: 0o700 });
    const openssl = (args: string[]) => {
      const result = spawnSync('openssl', args, { encoding: 'utf8' });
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
    writeComposeEnvFile(plan);

    progress('starting compose infrastructure');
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
      { cwd: plan.worktreeRoot, env: { ...env, ...composeEnv } }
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
      readyTimeoutMs,
      { anyUnder500: true }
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
      startWorker(worker);
      await waitForHttp(
        `${plan.origins[worker.originName]}/`,
        worker.name,
        () => services.get(worker.name),
        readyTimeoutMs,
        { anyUnder500: true }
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
      readyTimeoutMs,
      { anyUnder500: true }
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
      readyTimeoutMs,
      { anyUnder500: true }
    );

    progress('starting web app');
    startNodeService({
      name: 'web',
      cwd: join(plan.worktreeRoot, 'apps/web'),
      command: nextBinary(plan.worktreeRoot, 'web'),
      args: ['dev', '-H', '127.0.0.1', '-p', String(plan.ports.web)],
      port: plan.ports.web,
      originName: 'web',
      extraEnv: {
        NODE_ENV: 'development',
        PORT: String(plan.ports.web),
        KILO_NEXT_DIST_DIR: nextDistDir(plan, 'web'),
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
      cwd: join(plan.worktreeRoot, 'apps/ai-gateway'),
      command: nextBinary(plan.worktreeRoot, 'ai-gateway'),
      args: ['dev', '-H', '127.0.0.1', '-p', String(plan.ports.aiGateway)],
      port: plan.ports.aiGateway,
      originName: 'aiGateway',
      extraEnv: {
        NODE_ENV: 'development',
        AI_GATEWAY_PORT: String(plan.ports.aiGateway),
        AI_GATEWAY_WEB_PORT: String(plan.ports.web),
        KILO_NEXT_DIST_DIR: nextDistDir(plan, 'ai-gateway'),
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

    writePidRecords(plan, services);
    writeConnectionDescriptor(plan);
    progress(`ready ${plan.instanceId}`);

    return {
      plan,
      mocks,
      env,
      services,
      async stop() {
        await stopOwned(true);
      },
    };
  } catch (error) {
    await stopOwned(true).catch(stopError => {
      console.error(`[isolated] cleanup after failure failed: ${String(stopError)}`);
    });
    throw error;
  }
}

/**
 * Stops an instance using only its root record, for callers that no longer hold the process
 * handles (or a second cleanup pass after a crash). Refuses roots whose ownership doesn't match.
 */
export function cleanupIsolatedInstance(input: {
  root: string;
  instanceId: string;
  ownerToken: string;
}): void {
  if (!existsSync(input.root)) {
    throw new Error(`Isolated instance root is missing: ${input.root}`);
  }
  assertOwnsRoot(input);
  const descriptor = readConnectionDescriptor(join(input.root, 'connection.json'));
  if (descriptor.instanceId !== input.instanceId) {
    throw new Error('Connection descriptor instance id does not match ownership');
  }
  const planShim = {
    instanceId: input.instanceId,
    worktreeRoot: descriptor.worktreeRoot,
    root: input.root,
    portOffset: descriptor.portOffset,
    leasePath: join(
      descriptor.worktreeRoot,
      '.wrangler',
      'isolated',
      'leases',
      `offset-${descriptor.portOffset}.json`
    ),
    names: descriptor.names,
  } as IsolatedEnvironmentPlan;
  killRecordedProcesses(planShim);
  composeDown(planShim, join(input.root, 'compose.env'));
  removeIdentityContainer(planShim);
  assertOwnsRoot(input);
  rmSync(input.root, { recursive: true, force: true });
  releasePortOffsetLease(planShim);
}

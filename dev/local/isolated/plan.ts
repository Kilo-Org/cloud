import { createHash, randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:net';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { LOCAL_BASE_PORTS } from '../local-ports';
import { LOCAL_NEXTJS_BASE_PORT } from '../service-ports.mjs';
import { withProcessLock } from '../process-lock';
import {
  expectedSandboxRuntimeVersions,
  readRuntimeLocalBundleManifest,
  RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
  type RuntimeLocalBundleManifest,
} from '../../../services/cloud-agent-next/scripts/runtime-local-bundle';

/**
 * Base loopback ports of the local Cloud stack. Every isolated instance shifts all of them by
 * one offset (`KILO_PORT_OFFSET`), so the instance's origins derive from the same offset the
 * development contracts use. Mocks for external boundaries sit beyond the stack ports.
 */
export const ISOLATED_BASE_PORTS = {
  web: LOCAL_NEXTJS_BASE_PORT,
  aiGateway: 3010,
  postgres: 5432,
  redis: 6379,
  redisHttp: 8079,
  uts: 8800,
  utsFeed: 8801,
  sts: 8825,
  localSecretManager: 8826,
  cloudAgentNext: 8794,
  fakeLlm: 8811,
  sessionIngest: 8821,
  sessionSync: 8817,
  gitTokenService: 8802,
  notifications: 8804,
  containerUsageMeter: 8813,
  eventService: 8809,
  localKms: 8900,
  identityDb: 55432,
} as const;

export type IsolatedServiceName = keyof typeof ISOLATED_BASE_PORTS;

export const ISOLATED_MOCK_SERVICES = {
  mailgun: 9900,
  turnstile: 9901,
  stytch: 9902,
  stripe: 9903,
} as const;

export type IsolatedMockServiceName = keyof typeof ISOLATED_MOCK_SERVICES;

export const MAX_PORT_OFFSET = 5000;

const basePorts = { ...ISOLATED_BASE_PORTS, ...ISOLATED_MOCK_SERVICES };
const isolatedBasePorts = new Set<number>(Object.values(basePorts));
const isolatedPortDifferences = new Set<number>(
  [...isolatedBasePorts].flatMap(port =>
    [...isolatedBasePorts]
      .filter(other => other > port && other - port <= MAX_PORT_OFFSET)
      .map(other => other - port)
  )
);
const defaultStackCollisionOffsets = new Set<number>(
  [...isolatedBasePorts].flatMap(port =>
    [...LOCAL_BASE_PORTS]
      .filter(defaultPort => defaultPort > port && defaultPort - port <= MAX_PORT_OFFSET)
      .map(defaultPort => defaultPort - port)
  )
);

function shiftedPorts(offset: number) {
  return Object.fromEntries(
    Object.entries(basePorts).map(([name, port]) => [name, port + offset])
  ) as Record<keyof typeof basePorts, number>;
}

/**
 * True when shifting the stack by `offset` would collide with the default (offset 0) stack's
 * base ports. Offsets that collide with one another are prevented by exclusive leases.
 */
export function offsetCollidesWithBasePorts(offset: number): boolean {
  if (!Number.isInteger(offset) || offset <= 0 || offset > MAX_PORT_OFFSET) return false;
  return defaultStackCollisionOffsets.has(offset);
}

export function offsetsCollide(left: number, right: number): boolean {
  return left !== right && isolatedPortDifferences.has(Math.abs(left - right));
}

const instanceIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{2,48}$/, 'instance id must be a lowercase slug');

export function instanceSlug(label: string | undefined, fallback = 'env'): string {
  const raw = (label ?? fallback).toLowerCase();
  const slug = raw
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug === '' ? fallback : slug;
}

export const loopbackOriginSchema = z.string().refine(value => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.username === '' &&
      url.password === '' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}, 'origin must be a loopback http or https origin');

export function assertLoopbackOrigin(origin: string, label: string): string {
  const parsed = loopbackOriginSchema.safeParse(origin);
  if (!parsed.success) {
    throw new Error(
      `${label} must be a loopback http(s) origin without credentials, got ${origin}`
    );
  }
  return origin;
}

export const bundleIdentitySchema = z
  .object({
    dir: z.string().min(1),
    manifestPath: z.string().min(1),
    sandboxRevision: z.string().min(1),
    releases: z
      .array(
        z
          .object({
            harness: z.string().min(1),
            descriptorSha256: z.string().regex(/^[a-f0-9]{64}$/),
            cliVersion: z.string().min(1),
            observedCliVersion: z.string().min(1),
            wrapperVersion: z.string().min(1),
            wrapperSdkVersion: z.string().min(1),
            protocol: z.string().min(1),
            artifacts: z
              .array(
                z.object({
                  role: z.string().min(1),
                  sha256: z.string().regex(/^[a-f0-9]{64}$/),
                  transferBytes: z.number().int().positive(),
                })
              )
              .length(2),
          })
          .strict()
      )
      .min(1),
    expectedSandboxVersions: z
      .object({ kiloCliVersion: z.string().min(1), wrapperVersion: z.string().min(1) })
      .strict(),
    declaredDeviation: z.string().min(1),
  })
  .strict();

export type BundleIdentity = z.infer<typeof bundleIdentitySchema>;

export async function readVerifiedBundleIdentity(bundleDir: string): Promise<BundleIdentity> {
  const resolved = resolve(bundleDir);
  let manifest: RuntimeLocalBundleManifest;
  try {
    manifest = await readRuntimeLocalBundleManifest(resolved);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid local runtime bundle at ${resolved}: ${reason}`);
  }
  return bundleIdentitySchema.parse({
    dir: resolved,
    manifestPath: join(resolved, 'manifest.json'),
    sandboxRevision: manifest.sandboxRevision,
    releases: manifest.releases,
    expectedSandboxVersions: expectedSandboxRuntimeVersions(manifest),
    declaredDeviation: RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION.scope,
  });
}

export const isolatedSecretsSchema = z
  .object({
    nextauthSecret: z.string().min(32),
    internalApiSecret: z.string().min(32),
    callbackTokenSecret: z.string().min(32),
    brokerKeySecret: z.string().min(32),
    ownershipToken: z.string().min(32),
    stripeWebhookSecret: z.string().min(16),
    stytchProjectSecret: z.string().min(16),
    mockApiToken: z.string().min(16),
  })
  .strict();

export type IsolatedSecrets = z.infer<typeof isolatedSecretsSchema>;

function generateSecrets(): IsolatedSecrets {
  return {
    nextauthSecret: randomBytes(32).toString('base64url'),
    internalApiSecret: randomBytes(32).toString('base64url'),
    callbackTokenSecret: randomBytes(32).toString('base64url'),
    brokerKeySecret: randomBytes(32).toString('base64url'),
    ownershipToken: randomBytes(32).toString('base64url'),
    stripeWebhookSecret: `whsec_${randomBytes(24).toString('hex')}`,
    stytchProjectSecret: `secret_test_${randomBytes(24).toString('hex')}`,
    mockApiToken: randomBytes(24).toString('base64url'),
  };
}

export const environmentNamesSchema = z
  .object({
    composeProject: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    database: z.string().regex(/^[a-z][a-z0-9_]*$/),
    redisKeyPrefix: z.string().min(1),
    containers: z
      .object({
        postgres: z.string().min(1),
        redis: z.string().min(1),
        redisHttp: z.string().min(1),
        localKms: z.string().min(1),
        identityDb: z.string().min(1),
      })
      .strict(),
    volumes: z
      .object({
        postgres: z.string().min(1),
        redis: z.string().min(1),
        localKms: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type EnvironmentNames = z.infer<typeof environmentNamesSchema>;

export const connectionDescriptorSchema = z
  .object({
    version: z.literal(1),
    instanceId: instanceIdSchema,
    worktreeRoot: z.string().min(1),
    root: z.string().min(1),
    portOffset: z.number().int().min(1).max(MAX_PORT_OFFSET),
    stateRoot: z.string().min(1),
    registryPath: z.string().min(1),
    origins: z.record(z.string(), loopbackOriginSchema),
    ports: z.record(z.string(), z.number().int().min(1).max(65535)),
    names: environmentNamesSchema,
    bundle: bundleIdentitySchema,
    deviations: z.array(z.string().min(1)).min(1),
    createdAt: z.string().datetime(),
  })
  .strict();

export type ConnectionDescriptor = z.infer<typeof connectionDescriptorSchema>;

export const ownershipRecordSchema = z
  .object({
    version: z.literal(1),
    instanceId: instanceIdSchema,
    root: z.string().min(1),
    portOffset: z.number().int().min(1).max(MAX_PORT_OFFSET),
    composeProject: z.string().min(1),
    database: z.string().min(1),
    ownerToken: z.string().min(32),
    createdAt: z.string().datetime(),
  })
  .strict();

export type OwnershipRecord = z.infer<typeof ownershipRecordSchema>;

export type IsolatedEnvironmentPlan = {
  instanceId: string;
  worktreeRoot: string;
  root: string;
  portOffset: number;
  leasePath: string;
  stateRoot: string;
  registryPath: string;
  authDir: string;
  configDir: string;
  runtimeStateRoot: string;
  logsDir: string;
  descriptorPath: string;
  ownershipPath: string;
  secretsPath: string;
  secrets: IsolatedSecrets;
  origins: Record<string, string>;
  ports: Record<string, number>;
  names: EnvironmentNames;
  bundle: BundleIdentity;
  deviations: string[];
  descriptor: ConnectionDescriptor;
  ownership: OwnershipRecord;
};

export const DECLARED_ISOLATED_DEVIATIONS: readonly string[] = [
  'loopback-endpoints-only',
  'ephemeral-port-offset-and-unique-names',
  'generated-per-attempt-secrets',
  'synthetic-accounts-created-by-normal-sign-in',
  'local-mail-turnstile-stytch-stripe-boundaries-at-external-interfaces',
  'deterministic-provider-behind-normal-gateway-catalog',
  'local-only-runtime-bundle-import-into-fresh-state-root',
];

function assertDirectoryIfPresent(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) {
    throw new Error(`Expected a real directory, not a symlink or file: ${path}`);
  }
}

function isolatedBase(worktreeRoot: string): string {
  const worktree = resolve(worktreeRoot);
  const wrangler = join(worktree, '.wrangler');
  const base = join(wrangler, 'isolated');
  for (const path of [worktree, wrangler, base]) assertDirectoryIfPresent(path);
  return base;
}

function assertSafeInstanceRoot(worktreeRoot: string, root: string): void {
  const base = isolatedBase(worktreeRoot);
  if (
    resolve(root) !== root ||
    dirname(root) !== base ||
    basename(root).toLowerCase() === 'leases' ||
    !/^[A-Za-z0-9._/-]+$/.test(root)
  ) {
    throw new Error(`Instance root must be a direct child of ${base}, excluding leases`);
  }
  assertDirectoryIfPresent(root);
}

function leasesDirectory(worktreeRoot: string): string {
  const dir = join(isolatedBase(worktreeRoot), 'leases');
  assertDirectoryIfPresent(dir);
  return dir;
}

type LeaseRecord = z.infer<typeof leaseRecordSchema>;

const leaseRecordSchema = z
  .object({
    offset: z.number().int().min(1).max(MAX_PORT_OFFSET),
    instanceId: instanceIdSchema,
    root: z.string().min(1),
    pid: z.number().int().positive().max(2_147_483_647).optional(),
    ownerDigest: z.string().length(64).optional(),
    createdAt: z.string().datetime(),
  })
  .strict();

async function canBindPort(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

function isPortReachable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = (reachable: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(250, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function portsAvailable(offset: number): Promise<boolean> {
  for (const port of Object.values(shiftedPorts(offset))) {
    if (await isPortReachable(port)) return false;
    if (!(await canBindPort(port))) return false;
  }
  return true;
}

// Hold the lock only for synchronous scans and mutations, never while probing ports.
function withLeaseLock<T>(worktreeRoot: string, mutate: (dir: string) => T): T {
  const deadline = Date.now() + 6000;
  for (;;) {
    const dir = leasesDirectory(worktreeRoot);
    try {
      return withProcessLock(join(dir, '.lock'), 'Isolated port leases', () => mutate(dir));
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (error.cause as NodeJS.ErrnoException | undefined)?.code !== 'ELOCKED' ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function readLease(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error(`Expected a regular lease file: ${path}`);
  const contents = readFileSync(path, 'utf8');
  let record: LeaseRecord | undefined;
  try {
    record = leaseRecordSchema.safeParse(JSON.parse(contents)).data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { contents, record };
}

function readLeases(dir: string) {
  const leases = [];
  for (const file of readdirSync(dir)) {
    const match = /^offset-([1-9]\d{0,3})\.json$/.exec(file);
    if (!match || Number(match[1]) > MAX_PORT_OFFSET) continue;
    const path = join(dir, file);
    const lease = readLease(path);
    if (lease) leases.push({ path, offset: Number(match[1]), ...lease });
  }
  return leases;
}

function leaseOwnerAlive(record: LeaseRecord): boolean {
  // Older leases have no PID. Allow startup time before relying on listener probes.
  if (record.pid === undefined) return Date.now() - Date.parse(record.createdAt) < 600_000;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

export async function claimPortOffsetLease(input: {
  worktreeRoot: string;
  instanceId: string;
  root: string;
  preferredOffset?: number;
  ownerToken?: string;
}): Promise<{ offset: number; leasePath: string; createdAt: string }> {
  assertSafeInstanceRoot(input.worktreeRoot, input.root);
  if (existsSync(input.root)) throw new Error(`Instance root already exists: ${input.root}`);
  mkdirSync(leasesDirectory(input.worktreeRoot), { recursive: true, mode: 0o700 });

  const stale = new Map<string, string>();
  for (const lease of withLeaseLock(input.worktreeRoot, readLeases)) {
    if (lease.record?.offset === lease.offset && leaseOwnerAlive(lease.record)) continue;
    // A crashed launcher can leave detached services or containers running.
    if (await portsAvailable(lease.offset)) stale.set(lease.path, lease.contents);
  }

  const candidates: number[] = [];
  if (input.preferredOffset !== undefined) {
    candidates.push(input.preferredOffset);
  } else {
    const start = 100 + Math.floor(Math.random() * 20) * 100;
    for (let offset = start; offset <= MAX_PORT_OFFSET - 100; offset += 100) {
      candidates.push(offset);
    }
    for (let offset = 100; offset < start; offset += 100) candidates.push(offset);
  }

  while (candidates.length > 0) {
    const lease = withLeaseLock(input.worktreeRoot, leaseDir => {
      const active = readLeases(leaseDir).filter(current => {
        if (stale.get(current.path) !== current.contents) return true;
        unlinkSync(current.path);
        return false;
      });
      stale.clear();
      if (
        active.some(
          ({ record }) => record?.root === input.root || record?.instanceId === input.instanceId
        )
      ) {
        throw new Error('Isolated instance root or id is already leased');
      }
      for (;;) {
        const offset = candidates.shift();
        if (offset === undefined) return undefined;
        if (!Number.isInteger(offset) || offset <= 0 || offset > MAX_PORT_OFFSET) continue;
        if (offsetCollidesWithBasePorts(offset)) continue;
        if (active.some(other => other.offset === offset || offsetsCollide(other.offset, offset)))
          continue;
        const leasePath = join(leaseDir, `offset-${offset}.json`);
        const record: LeaseRecord = {
          offset,
          instanceId: input.instanceId,
          root: input.root,
          pid: process.pid,
          ownerDigest:
            input.ownerToken && createHash('sha256').update(input.ownerToken).digest('hex'),
          createdAt: new Date().toISOString(),
        };
        writeFileSync(leasePath, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
        return { offset, leasePath, createdAt: record.createdAt };
      }
    });
    if (!lease) break;
    let available = false;
    try {
      available = await portsAvailable(lease.offset);
      if (available) return lease;
    } finally {
      if (!available) {
        releasePortOffsetLease({
          ...input,
          portOffset: lease.offset,
          leasePath: lease.leasePath,
          descriptor: lease,
        });
      }
    }
  }
  throw new Error('No collision-free local port offset is available for an isolated instance');
}

type LeaseOwner = Pick<
  IsolatedEnvironmentPlan,
  'worktreeRoot' | 'root' | 'instanceId' | 'leasePath' | 'portOffset'
> & {
  descriptor: Pick<ConnectionDescriptor, 'createdAt'>;
};

function ownsLease(dir: string, plan: LeaseOwner): boolean {
  if (plan.leasePath !== join(dir, `offset-${plan.portOffset}.json`)) return false;
  const record = readLease(plan.leasePath)?.record;
  return (
    record?.offset === plan.portOffset &&
    record.root === plan.root &&
    record.instanceId === plan.instanceId &&
    record.createdAt === plan.descriptor.createdAt
  );
}

export function releasePortOffsetLease(plan: LeaseOwner): void {
  if (!existsSync(leasesDirectory(plan.worktreeRoot))) return;
  withLeaseLock(plan.worktreeRoot, dir => {
    if (ownsLease(dir, plan)) unlinkSync(plan.leasePath);
  });
}

// The root and its ownership record may already be gone after an interrupted teardown.
export function releaseMissingRootLease(input: RootOwner): void {
  assertSafeInstanceRoot(input.worktreeRoot, input.root);
  if (!existsSync(leasesDirectory(input.worktreeRoot))) return;
  const digest = createHash('sha256').update(input.ownerToken).digest('hex');
  withLeaseLock(input.worktreeRoot, dir => {
    if (existsSync(input.root)) return;
    for (const { path, record } of readLeases(dir)) {
      if (
        record?.root === input.root &&
        record.instanceId === input.instanceId &&
        record.ownerDigest === digest
      ) {
        unlinkSync(path);
      }
    }
  });
}

function environmentNames(instanceId: string): EnvironmentNames {
  const shortId = instanceId.slice(-8);
  const composeProject = instanceId.replace(/^iso-/, 'kilo-iso-').slice(0, 63);
  return {
    composeProject,
    database: `cloud_${shortId.replace(/[^a-z0-9]/g, '_')}`,
    redisKeyPrefix: `${instanceId}:`,
    containers: {
      postgres: `${composeProject}-postgres-1`,
      redis: `${composeProject}-redis-1`,
      redisHttp: `${composeProject}-redis-http-1`,
      localKms: `${composeProject}-local-kms-1`,
      identityDb: `${composeProject}-uts-postgres`,
    },
    volumes: {
      postgres: `${composeProject}_postgres_data`,
      redis: `${composeProject}_redis_data`,
      localKms: `${composeProject}_local_kms_data`,
    },
  };
}

export async function planIsolatedEnvironment(input: {
  worktreeRoot: string;
  root?: string;
  label?: string;
  bundleDir: string;
  portOffset?: number;
  instanceId?: string;
}): Promise<IsolatedEnvironmentPlan> {
  const worktreeRoot = resolve(input.worktreeRoot);
  if (!existsSync(worktreeRoot)) throw new Error(`Worktree root does not exist: ${worktreeRoot}`);

  const bundle = await readVerifiedBundleIdentity(input.bundleDir);
  const instanceId = instanceIdSchema.parse(
    input.instanceId ?? `iso-${instanceSlug(input.label)}-${randomBytes(4).toString('hex')}`
  );
  const root = input.root ?? join(worktreeRoot, '.wrangler', 'isolated', instanceId);
  const secrets = generateSecrets();
  const lease = await claimPortOffsetLease({
    worktreeRoot,
    instanceId,
    root,
    preferredOffset: input.portOffset,
    ownerToken: secrets.ownershipToken,
  });
  const portOffset = lease.offset;

  const ports = shiftedPorts(portOffset);
  const origins: Record<string, string> = {
    web: `http://localhost:${ports.web}`,
    aiGateway: `http://localhost:${ports.aiGateway}`,
    uts: `http://localhost:${ports.uts}`,
    utsFeed: `http://localhost:${ports.utsFeed}`,
    sts: `http://localhost:${ports.sts}`,
    localSecretManager: `http://localhost:${ports.localSecretManager}`,
    cloudAgentNext: `http://localhost:${ports.cloudAgentNext}`,
    fakeLlm: `http://localhost:${ports.fakeLlm}`,
    sessionIngest: `http://localhost:${ports.sessionIngest}`,
    sessionSync: `http://localhost:${ports.sessionSync}`,
    gitTokenService: `http://localhost:${ports.gitTokenService}`,
    notifications: `http://localhost:${ports.notifications}`,
    containerUsageMeter: `http://localhost:${ports.containerUsageMeter}`,
    eventService: `http://localhost:${ports.eventService}`,
    localKms: `http://localhost:${ports.localKms}`,
    postgres: `http://localhost:${ports.postgres}`,
    redis: `http://localhost:${ports.redis}`,
    redisHttp: `http://localhost:${ports.redisHttp}`,
    identityDb: `http://localhost:${ports.identityDb}`,
    mailgun: `http://localhost:${ports.mailgun}`,
    turnstile: `http://localhost:${ports.turnstile}`,
    stytch: `http://localhost:${ports.stytch}`,
    stripe: `http://localhost:${ports.stripe}`,
  };
  for (const [name, origin] of Object.entries(origins)) assertLoopbackOrigin(origin, name);

  const names = environmentNames(instanceId);
  const stateRoot = join(root, 'state');
  const createdAt = lease.createdAt;
  const deviations = [...DECLARED_ISOLATED_DEVIATIONS];

  const descriptor = connectionDescriptorSchema.parse({
    version: 1,
    instanceId,
    worktreeRoot,
    root,
    portOffset,
    stateRoot,
    registryPath: join(root, 'wrangler-registry'),
    origins,
    ports,
    names,
    bundle,
    deviations,
    createdAt,
  });
  const ownership = ownershipRecordSchema.parse({
    version: 1,
    instanceId,
    root,
    portOffset,
    composeProject: names.composeProject,
    database: names.database,
    ownerToken: secrets.ownershipToken,
    createdAt,
  });

  return {
    instanceId,
    worktreeRoot,
    root,
    portOffset,
    leasePath: lease.leasePath,
    stateRoot,
    registryPath: descriptor.registryPath,
    authDir: join(root, 'auth'),
    configDir: join(root, 'workers'),
    runtimeStateRoot: join(stateRoot, 'cloud-agent-next'),
    logsDir: join(root, 'logs'),
    descriptorPath: join(root, 'connection.json'),
    ownershipPath: join(root, 'ownership.json'),
    secretsPath: join(root, 'secrets.json'),
    secrets,
    origins,
    ports,
    names,
    bundle,
    deviations,
    descriptor,
    ownership,
  };
}

export function writeIsolatedPlanFiles(plan: IsolatedEnvironmentPlan): void {
  assertSafeInstanceRoot(plan.worktreeRoot, plan.root);
  const created = withLeaseLock(plan.worktreeRoot, dir => {
    if (!ownsLease(dir, plan)) throw new Error('Isolated port lease ownership verification failed');
    mkdirSync(plan.root, { mode: 0o700 });
    return lstatSync(plan.root);
  });
  if (!created.isDirectory()) throw new Error(`Expected a fresh instance directory: ${plan.root}`);
  try {
    for (const dir of [plan.authDir, plan.configDir, plan.stateRoot, plan.logsDir]) {
      mkdirSync(dir, { mode: 0o700 });
    }
    writeFileSync(plan.secretsPath, `${JSON.stringify(plan.secrets, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    writeFileSync(plan.ownershipPath, `${JSON.stringify(plan.ownership, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    assertSafeInstanceRoot(plan.worktreeRoot, plan.root);
    const current = lstatSync(plan.root, { throwIfNoEntry: false });
    if (current?.dev === created.dev && current.ino === created.ino) {
      rmSync(plan.root, { recursive: true });
    }
    throw error;
  }
}

export function writeConnectionDescriptor(plan: IsolatedEnvironmentPlan): void {
  assertOwnsRoot({ ...plan, ownerToken: plan.secrets.ownershipToken });
  writeFileSync(plan.descriptorPath, `${JSON.stringify(plan.descriptor, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
}

export function readConnectionDescriptor(path: string): ConnectionDescriptor {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular connection descriptor file');
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const descriptor = connectionDescriptorSchema.parse(raw);
  for (const [name, origin] of Object.entries(descriptor.origins)) {
    assertLoopbackOrigin(origin, name);
  }
  return descriptor;
}

type RootOwner = {
  worktreeRoot: string;
  root: string;
  instanceId: string;
  ownerToken: string;
};

export function assertOwnsRoot(input: RootOwner): OwnershipRecord {
  assertSafeInstanceRoot(input.worktreeRoot, input.root);
  const ownershipPath = join(input.root, 'ownership.json');
  if (!lstatSync(ownershipPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Refusing to clean up ${input.root}: ownership record is missing or not a regular file`
    );
  }
  const record = ownershipRecordSchema.parse(
    JSON.parse(readFileSync(ownershipPath, 'utf8')) as unknown
  );
  if (
    record.instanceId !== input.instanceId ||
    record.ownerToken !== input.ownerToken ||
    record.root !== input.root
  ) {
    throw new Error(`Refusing to clean up ${input.root}: ownership verification failed`);
  }
  return record;
}

export class DescriptorOwnershipError extends Error {}

export function readOwnedConnectionDescriptor(input: RootOwner): ConnectionDescriptor {
  const owner = assertOwnsRoot(input);
  const descriptor = readConnectionDescriptor(join(input.root, 'connection.json'));
  if (
    descriptor.worktreeRoot !== resolve(input.worktreeRoot) ||
    descriptor.root !== owner.root ||
    descriptor.stateRoot !== join(owner.root, 'state') ||
    descriptor.registryPath !== join(owner.root, 'wrangler-registry') ||
    descriptor.instanceId !== owner.instanceId ||
    descriptor.createdAt !== owner.createdAt ||
    descriptor.portOffset !== owner.portOffset ||
    descriptor.names.composeProject !== owner.composeProject ||
    descriptor.names.database !== owner.database ||
    !isDeepStrictEqual(descriptor.names, environmentNames(owner.instanceId)) ||
    !isDeepStrictEqual(descriptor.ports, shiftedPorts(owner.portOffset))
  ) {
    throw new DescriptorOwnershipError(
      `Refusing to clean up ${input.root}: connection descriptor does not match ownership`
    );
  }
  return descriptor;
}

export function descriptorWithinRoot(descriptorPath: string, root: string): void {
  const resolvedRoot = resolve(root);
  const resolvedDescriptor = resolve(descriptorPath);
  const rel = relative(resolvedRoot, resolvedDescriptor);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Connection descriptor must live inside the instance root');
  }
}

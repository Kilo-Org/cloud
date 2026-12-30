import { randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:net';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { z } from 'zod';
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
  web: 3000,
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

const ISOLATED_CORE_SERVICES: readonly IsolatedServiceName[] = [
  'web',
  'aiGateway',
  'postgres',
  'redis',
  'redisHttp',
  'uts',
  'utsFeed',
  'sts',
  'localSecretManager',
  'cloudAgentNext',
  'fakeLlm',
  'sessionIngest',
  'sessionSync',
  'gitTokenService',
  'notifications',
  'containerUsageMeter',
  'eventService',
  'localKms',
  'identityDb',
];

const basePortValues = Object.values(ISOLATED_BASE_PORTS);
const basePortSet = new Set<number>(basePortValues);
const basePortDifferences = new Set<number>(
  basePortValues.flatMap(left => basePortValues.map(right => Math.abs(left - right)))
);

export const MAX_PORT_OFFSET = 5000;

function shiftedPorts(offset: number): Record<IsolatedServiceName, number> {
  return Object.fromEntries(
    ISOLATED_CORE_SERVICES.map(name => [name, ISOLATED_BASE_PORTS[name] + offset])
  ) as Record<IsolatedServiceName, number>;
}

/**
 * True when shifting the stack by `offset` would collide with the default (offset 0) stack's
 * base ports. Offsets that collide with one another are prevented by exclusive leases.
 */
export function offsetCollidesWithBasePorts(offset: number): boolean {
  if (!Number.isInteger(offset) || offset <= 0 || offset > MAX_PORT_OFFSET) return false;
  return basePortValues.some(port => basePortSet.has(port + offset));
}

export function offsetsCollide(left: number, right: number): boolean {
  return left !== right && basePortDifferences.has(Math.abs(left - right));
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

function resolveInstanceRoot(worktreeRoot: string, root: string | undefined, instanceId: string) {
  const defaultRoot = join(worktreeRoot, '.wrangler', 'isolated', instanceId);
  const resolved = resolve(root ?? defaultRoot);
  if (!isAbsolute(resolved)) throw new Error('Instance root must be absolute');
  if (resolved === resolve(worktreeRoot))
    throw new Error('Instance root cannot be the worktree root');
  const rel = relative(resolve(worktreeRoot), resolved);
  if (rel === '' || rel.startsWith('..')) {
    // Roots outside the worktree are allowed, but never the filesystem root.
    if (resolved === '/' || resolved.length < 3) throw new Error('Instance root is unsafe');
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(resolved)) {
    throw new Error('Instance root must use a simple local path');
  }
  return resolved;
}

function leasesDirectory(worktreeRoot: string): string {
  return join(worktreeRoot, '.wrangler', 'isolated', 'leases');
}

type LeaseRecord = z.infer<typeof leaseRecordSchema>;

const leaseRecordSchema = z
  .object({
    offset: z.number().int().min(1).max(MAX_PORT_OFFSET),
    instanceId: instanceIdSchema,
    root: z.string().min(1),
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
  const ports = [
    ...Object.values(shiftedPorts(offset)),
    ...Object.values(ISOLATED_MOCK_SERVICES).map(port => port + offset),
  ];
  for (const port of ports) {
    if (await isPortReachable(port)) return false;
    if (!(await canBindPort(port))) return false;
  }
  return true;
}

export async function claimPortOffsetLease(input: {
  worktreeRoot: string;
  instanceId: string;
  root: string;
  preferredOffset?: number;
}): Promise<{ offset: number; leasePath: string }> {
  const leaseDir = leasesDirectory(input.worktreeRoot);
  mkdirSync(leaseDir, { recursive: true, mode: 0o700 });

  const activeOffsets: number[] = [];
  for (const file of readdirSync(leaseDir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const record = leaseRecordSchema.parse(
        JSON.parse(readFileSync(join(leaseDir, file), 'utf8'))
      );
      activeOffsets.push(record.offset);
    } catch {
      // Ignore malformed/abandoned lease files; they cannot collide with a valid claim.
    }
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

  for (const offset of candidates) {
    if (!Number.isInteger(offset) || offset <= 0 || offset > MAX_PORT_OFFSET) continue;
    if (offsetCollidesWithBasePorts(offset)) continue;
    if (activeOffsets.some(active => offsetsCollide(active, offset))) continue;
    const leasePath = join(leaseDir, `offset-${offset}.json`);
    let fd: number | undefined;
    try {
      fd = openSync(leasePath, 'wx', 0o600);
      const record: LeaseRecord = {
        offset,
        instanceId: input.instanceId,
        root: input.root,
        createdAt: new Date().toISOString(),
      };
      writeFileSync(fd, `${JSON.stringify(record)}\n`);
      closeSync(fd);
      fd = undefined;
      if (!(await portsAvailable(offset))) {
        unlinkSync(leasePath);
        continue;
      }
      return { offset, leasePath };
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('No collision-free local port offset is available for an isolated instance');
}

export function releasePortOffsetLease(plan: Pick<IsolatedEnvironmentPlan, 'leasePath'>): void {
  try {
    unlinkSync(plan.leasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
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
  const root = resolveInstanceRoot(worktreeRoot, input.root, instanceId);
  const lease = await claimPortOffsetLease({
    worktreeRoot,
    instanceId,
    root,
    preferredOffset: input.portOffset,
  });
  const portOffset = lease.offset;

  const ports = {
    ...shiftedPorts(portOffset),
    mailgun: ISOLATED_MOCK_SERVICES.mailgun + portOffset,
    turnstile: ISOLATED_MOCK_SERVICES.turnstile + portOffset,
    stytch: ISOLATED_MOCK_SERVICES.stytch + portOffset,
    stripe: ISOLATED_MOCK_SERVICES.stripe + portOffset,
  };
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

  const shortId = instanceId.slice(-8);
  const composeProject = `${instanceId}`.replace(/^iso-/, 'kilo-iso-').slice(0, 63);
  const names: EnvironmentNames = {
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

  const secrets = generateSecrets();
  const stateRoot = join(root, 'state');
  const createdAt = new Date().toISOString();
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
    composeProject,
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
  mkdirSync(plan.root, { recursive: true, mode: 0o700 });
  for (const dir of [
    plan.authDir,
    plan.configDir,
    plan.stateRoot,
    plan.logsDir,
    dirname(plan.descriptorPath),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(plan.secretsPath, `${JSON.stringify(plan.secrets, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(plan.ownershipPath, `${JSON.stringify(plan.ownership, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function writeConnectionDescriptor(plan: IsolatedEnvironmentPlan): void {
  mkdirSync(plan.root, { recursive: true, mode: 0o700 });
  writeFileSync(plan.descriptorPath, `${JSON.stringify(plan.descriptor, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function readConnectionDescriptor(path: string): ConnectionDescriptor {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const descriptor = connectionDescriptorSchema.parse(raw);
  for (const [name, origin] of Object.entries(descriptor.origins)) {
    assertLoopbackOrigin(origin, name);
  }
  return descriptor;
}

export function assertOwnsRoot(input: {
  root: string;
  instanceId: string;
  ownerToken: string;
}): void {
  const ownershipPath = join(input.root, 'ownership.json');
  if (!existsSync(ownershipPath)) {
    throw new Error(`Refusing to clean up ${input.root}: ownership record is missing`);
  }
  const record = ownershipRecordSchema.parse(
    JSON.parse(readFileSync(ownershipPath, 'utf8')) as unknown
  );
  const actualRoot = realpathSync(input.root);
  const recordedRoot = existsSync(record.root) ? realpathSync(record.root) : resolve(record.root);
  if (
    record.instanceId !== input.instanceId ||
    record.ownerToken !== input.ownerToken ||
    recordedRoot !== actualRoot
  ) {
    throw new Error(`Refusing to clean up ${input.root}: ownership verification failed`);
  }
}

export function descriptorWithinRoot(descriptorPath: string, root: string): void {
  const resolvedRoot = resolve(root);
  const resolvedDescriptor = resolve(descriptorPath);
  const rel = relative(resolvedRoot, resolvedDescriptor);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Connection descriptor must live inside the instance root');
  }
}

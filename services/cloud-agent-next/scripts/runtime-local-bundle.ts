import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  RUNTIME_HARNESSES,
  type RuntimeHarness,
} from '../src/shared/control-plane-runtime-contract.js';
import { WRAPPER_VERSION } from '../src/shared/wrapper-version.js';
import {
  RUNTIME_ARTIFACT_ROLES,
  SHA256_PATTERN,
  parseRuntimeRelease,
  runtimeReleaseHarness,
  serializeRuntimeRelease,
  type RuntimeReleaseDescriptor,
} from '../src/sandbox-control/runtime-release.js';
import {
  runtimeArtifactObjectKey,
  runtimeArtifactReleaseKey,
  type ArtifactObjectStore,
} from '../src/sandbox-control/runtime-artifact-keys.js';
import { localR2ArtifactStore } from './runtime-publish-store.js';
import { publishImmutableObject, sha256 } from './runtime-publication.js';

export const RUNTIME_LOCAL_BUNDLE_FORMAT = 1;
export const RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT = 1;
export const RUNTIME_LOCAL_BUNDLE_LANE = 'local';
export const RUNTIME_LOCAL_VARS_FILE = 'runtime-local-vars.json';
export const RUNTIME_LOCAL_BUNDLE_METADATA_FILE = 'runtime-local-bundle.json';

export const RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION = {
  kind: 'declared-local-only-packaging-deviation',
  scope:
    'Imports an already verified local runtime bundle into isolated local Wrangler R2 state roots instead of rebuilding the wrapper and downloading pinned CLIs. Production runtime publication, descriptor and object keys, immutable stored-byte verification, runtime-free image selection and downloaded startup are unchanged.',
  justification: {
    reproducibility:
      'Reuses one immutable bundle with a fixed sandbox revision, descriptor digests and CLI/wrapper versions across fresh local state roots.',
    cost: 'Avoids rebuilding the wrapper and downloading pinned CLIs for every fresh local state root, saving setup time, network transfer and compute.',
  },
} as const;

const sha256Schema = z.string().regex(SHA256_PATTERN, 'invalid sha256');
const sandboxRevisionSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/, 'sandbox revision must be a safe identifier');
const versionSchema = z.string().min(1).max(128);

export const runtimeLocalBundleArtifactSchema = z
  .object({
    role: z.enum(RUNTIME_ARTIFACT_ROLES),
    sha256: sha256Schema,
    transferBytes: z.number().int().positive(),
  })
  .strict();

export const runtimeLocalBundleReleaseSchema = z
  .object({
    harness: z.enum(RUNTIME_HARNESSES),
    descriptorSha256: sha256Schema,
    cliVersion: versionSchema,
    observedCliVersion: versionSchema,
    wrapperVersion: versionSchema,
    wrapperSdkVersion: versionSchema,
    protocol: versionSchema,
    artifacts: z.array(runtimeLocalBundleArtifactSchema).length(2),
  })
  .strict();

export const runtimeLocalBundleManifestSchema = z
  .object({
    format: z.literal(RUNTIME_LOCAL_BUNDLE_FORMAT),
    lane: z.literal(RUNTIME_LOCAL_BUNDLE_LANE),
    sandboxRevision: sandboxRevisionSchema,
    releases: z.array(runtimeLocalBundleReleaseSchema).min(1).max(RUNTIME_HARNESSES.length),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const harnesses = new Set(manifest.releases.map(release => release.harness));
    if (harnesses.size !== manifest.releases.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['releases'],
        message: 'bundle must carry at most one release per harness',
      });
    }
    if (!harnesses.has('kilo')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['releases'],
        message: 'bundle must carry a kilo release',
      });
    }
    for (const [index, release] of manifest.releases.entries()) {
      const roles = new Set(release.artifacts.map(artifact => artifact.role));
      if (roles.size !== RUNTIME_ARTIFACT_ROLES.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['releases', index, 'artifacts'],
          message: 'release must carry exactly one artifact per role',
        });
      }
    }
  });

export const runtimeLocalBundleDeviationSchema = z
  .object({
    kind: z.literal('declared-local-only-packaging-deviation'),
    scope: z.string().min(1).max(2000),
    justification: z
      .object({
        reproducibility: z.string().min(1).max(1000),
        cost: z.string().min(1).max(1000),
      })
      .strict(),
  })
  .strict();

export const runtimeLocalBundleStateMetadataSchema = z
  .object({
    metadataFormat: z.literal(RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT),
    manifest: runtimeLocalBundleManifestSchema,
    declaredDeviation: runtimeLocalBundleDeviationSchema,
  })
  .strict();

export type RuntimeLocalBundleArtifact = z.infer<typeof runtimeLocalBundleArtifactSchema>;
export type RuntimeLocalBundleRelease = z.infer<typeof runtimeLocalBundleReleaseSchema>;
export type RuntimeLocalBundleManifest = z.infer<typeof runtimeLocalBundleManifestSchema>;
export type RuntimeLocalBundleDeviation = z.infer<typeof runtimeLocalBundleDeviationSchema>;
export type RuntimeLocalBundleStateMetadata = z.infer<typeof runtimeLocalBundleStateMetadataSchema>;

export type RuntimeLocalBundleDescriptors = {
  kilo: string;
  kilo2?: string;
};

export type RuntimeLocalBundleVars = {
  RUNTIME_STARTUP_MODE: 'downloaded';
  NATIVE_RUNTIME_IMAGE: 'runtime-free';
  RUNTIME_RELEASE_DESCRIPTOR: string;
  RUNTIME_RELEASE_DESCRIPTOR_KILO2?: string;
};

export function sandboxObservedCliVersion(cliVersion: string): string {
  return cliVersion.startsWith('kilo2 v') ? cliVersion.slice('kilo2 v'.length) : cliVersion;
}

export function assertRuntimeLocalBundleLane(lane: unknown): typeof RUNTIME_LOCAL_BUNDLE_LANE {
  if (lane === RUNTIME_LOCAL_BUNDLE_LANE) return lane;
  throw new Error(
    `Unsupported runtime local bundle lane: ${typeof lane === 'string' ? lane : JSON.stringify(lane)} (only local is supported)`
  );
}

export function parseRuntimeLocalBundleSandboxRevision(value: string): string {
  const parsed = sandboxRevisionSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? 'invalid sandbox revision');
  return parsed.data;
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error(`${label} must be an object`);
  return raw as Record<string, unknown>;
}

export function parseRuntimeLocalBundleManifest(
  text: string,
  requestedLane?: unknown
): RuntimeLocalBundleManifest {
  if (requestedLane !== undefined) assertRuntimeLocalBundleLane(requestedLane);
  const record = parseJsonObject(text, 'Runtime local bundle manifest');
  if (record.format !== RUNTIME_LOCAL_BUNDLE_FORMAT)
    throw new Error(`Unsupported runtime local bundle format: ${String(record.format)}`);
  assertRuntimeLocalBundleLane(record.lane);
  const parsed = runtimeLocalBundleManifestSchema.safeParse(record);
  if (!parsed.success)
    throw new Error(
      `Invalid runtime local bundle manifest: ${parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
        .join('; ')}`
    );
  return parsed.data;
}

export function parseRuntimeLocalBundleStateMetadata(
  text: string
): RuntimeLocalBundleStateMetadata {
  const record = parseJsonObject(text, 'Runtime local bundle state metadata');
  const parsed = runtimeLocalBundleStateMetadataSchema.safeParse(record);
  if (!parsed.success)
    throw new Error(
      `Invalid runtime local bundle state metadata: ${parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'metadata'}: ${issue.message}`)
        .join('; ')}`
    );
  return parsed.data;
}

function releaseArtifacts(descriptor: RuntimeReleaseDescriptor): RuntimeLocalBundleArtifact[] {
  return descriptor.artifacts.map(artifact => ({
    role: artifact.role,
    sha256: artifact.sha256,
    transferBytes: artifact.transferBytes,
  }));
}

function sortedEntries<T>(map: Map<string, T>): Array<[string, T]> {
  return [...map.entries()].sort(([left], [right]) => left.localeCompare(right));
}

export async function assertRuntimeLocalBundleOutputAvailable(bundleDir: string): Promise<string> {
  const resolved = path.resolve(bundleDir);
  if (await pathExists(resolved))
    throw new Error(`Runtime local bundle output already exists: ${resolved}`);
  return resolved;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

const RUNTIME_LOCAL_BUNDLE_METADATA_MAX_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

async function lstatBundleFile(filePath: string, label: string) {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`Runtime local bundle is missing ${label}`);
    throw error;
  }
}

async function readBundleFile(
  filePath: string,
  label: string,
  limits: { maxBytes: number; expectedBytes?: number }
): Promise<Uint8Array> {
  const stats = await lstatBundleFile(filePath, label);
  if (!stats.isFile()) throw new Error(`Runtime local bundle ${label} is not a regular file`);
  if (limits.expectedBytes !== undefined && stats.size !== limits.expectedBytes)
    throw new Error(`Runtime local bundle ${label} has the wrong size`);
  if (stats.size > limits.maxBytes)
    throw new Error(
      `Runtime local bundle ${label} exceeds the maximum size of ${limits.maxBytes} bytes`
    );
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const openedStats = await handle.stat();
    if (!openedStats.isFile())
      throw new Error(`Runtime local bundle ${label} is not a regular file`);
    if (limits.expectedBytes !== undefined && openedStats.size !== limits.expectedBytes)
      throw new Error(`Runtime local bundle ${label} has the wrong size`);
    if (openedStats.size > limits.maxBytes)
      throw new Error(
        `Runtime local bundle ${label} exceeds the maximum size of ${limits.maxBytes} bytes`
      );
    const limit = limits.expectedBytes ?? limits.maxBytes;
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit + 1 - total));
      if (chunk.length === 0)
        throw new Error(
          `Runtime local bundle ${label} exceeds the maximum size of ${limits.maxBytes} bytes`
        );
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit)
        throw new Error(
          limits.expectedBytes === undefined
            ? `Runtime local bundle ${label} exceeds the maximum size of ${limits.maxBytes} bytes`
            : `Runtime local bundle ${label} has the wrong size`
        );
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    if (limits.expectedBytes !== undefined && total !== limits.expectedBytes)
      throw new Error(`Runtime local bundle ${label} has the wrong size`);
    return new Uint8Array(Buffer.concat(chunks, total));
  } finally {
    await handle.close();
  }
}

function verifyDescriptorBytes(
  descriptorSha256: string,
  bytes: Uint8Array
): { descriptor: RuntimeReleaseDescriptor; bytes: Uint8Array } {
  if (sha256(bytes) !== descriptorSha256)
    throw new Error(`Runtime release descriptor ${descriptorSha256} has the wrong digest`);
  let descriptor: RuntimeReleaseDescriptor;
  try {
    descriptor = parseRuntimeRelease(bytes);
  } catch {
    throw new Error(`Runtime release descriptor ${descriptorSha256} is invalid`);
  }
  const canonical = serializeRuntimeRelease(descriptor);
  if (sha256(canonical) !== descriptorSha256)
    throw new Error(`Runtime release descriptor ${descriptorSha256} is not canonical`);
  return { descriptor, bytes: canonical };
}

function verifyReleaseMetadata(
  release: RuntimeLocalBundleRelease,
  descriptor: RuntimeReleaseDescriptor
): void {
  if (
    release.cliVersion !== descriptor.cliVersion ||
    release.observedCliVersion !== sandboxObservedCliVersion(descriptor.cliVersion) ||
    release.wrapperSdkVersion !== descriptor.wrapperSdkVersion ||
    release.protocol !== descriptor.protocol
  )
    throw new Error(
      `Runtime local bundle version metadata for ${release.harness} does not match its descriptor`
    );
  const listed = new Map(release.artifacts.map(artifact => [artifact.role, artifact]));
  if (listed.size !== RUNTIME_ARTIFACT_ROLES.length)
    throw new Error(`Runtime local bundle release ${release.harness} has duplicate artifact roles`);
  for (const artifact of descriptor.artifacts) {
    const entry = listed.get(artifact.role);
    if (
      !entry ||
      entry.sha256 !== artifact.sha256 ||
      entry.transferBytes !== artifact.transferBytes
    )
      throw new Error(
        `Runtime local bundle artifact metadata for ${release.harness} does not match its descriptor`
      );
  }
}

export async function exportRuntimeLocalBundle(input: {
  store: ArtifactObjectStore;
  bundleDir: string;
  descriptors: RuntimeLocalBundleDescriptors;
  sandboxRevision: string;
  wrapperVersion?: string;
  lane?: unknown;
}): Promise<RuntimeLocalBundleManifest> {
  const lane = assertRuntimeLocalBundleLane(input.lane ?? RUNTIME_LOCAL_BUNDLE_LANE);
  const sandboxRevision = parseRuntimeLocalBundleSandboxRevision(input.sandboxRevision);
  const wrapperVersion = versionSchema.safeParse(input.wrapperVersion ?? WRAPPER_VERSION);
  if (!wrapperVersion.success) throw new Error('invalid wrapper version');
  const bundleDir = await assertRuntimeLocalBundleOutputAvailable(input.bundleDir);

  const releases: RuntimeLocalBundleRelease[] = [];
  const objects = new Map<string, Uint8Array>();
  const descriptors = new Map<string, Uint8Array>();
  for (const harness of RUNTIME_HARNESSES) {
    const descriptorSha256 = harness === 'kilo' ? input.descriptors.kilo : input.descriptors.kilo2;
    if (descriptorSha256 === undefined) {
      if (harness === 'kilo') throw new Error('Runtime local bundle requires a kilo descriptor');
      continue;
    }
    if (!SHA256_PATTERN.test(descriptorSha256))
      throw new Error(`Runtime descriptor sha256 is invalid for ${harness}`);
    const descriptorBytes = await input.store.getBytes(runtimeArtifactReleaseKey(descriptorSha256));
    if (descriptorBytes === null)
      throw new Error(
        `Runtime release descriptor ${descriptorSha256} is missing from the source store`
      );
    const verified = verifyDescriptorBytes(descriptorSha256, descriptorBytes);
    const actualHarness = runtimeReleaseHarness(verified.descriptor);
    if (actualHarness !== harness)
      throw new Error(
        `Runtime release descriptor ${descriptorSha256} is for ${actualHarness}, expected ${harness}`
      );
    for (const artifact of verified.descriptor.artifacts) {
      const bytes = await input.store.getBytes(runtimeArtifactObjectKey(artifact.sha256));
      if (bytes === null)
        throw new Error(
          `Runtime artifact ${artifact.role} payload ${artifact.sha256} is missing from the source store`
        );
      if (bytes.byteLength !== artifact.transferBytes)
        throw new Error(
          `Runtime artifact ${artifact.role} payload ${artifact.sha256} has the wrong size`
        );
      if (sha256(bytes) !== artifact.sha256)
        throw new Error(`Runtime artifact ${artifact.role} payload ${artifact.sha256} is corrupt`);
      objects.set(artifact.sha256, bytes);
    }
    descriptors.set(descriptorSha256, verified.bytes);
    releases.push({
      harness,
      descriptorSha256,
      cliVersion: verified.descriptor.cliVersion,
      observedCliVersion: sandboxObservedCliVersion(verified.descriptor.cliVersion),
      wrapperVersion: wrapperVersion.data,
      wrapperSdkVersion: verified.descriptor.wrapperSdkVersion,
      protocol: verified.descriptor.protocol,
      artifacts: releaseArtifacts(verified.descriptor),
    });
  }
  const manifest = runtimeLocalBundleManifestSchema.parse({
    format: RUNTIME_LOCAL_BUNDLE_FORMAT,
    lane,
    sandboxRevision,
    releases,
  });

  const parent = path.dirname(bundleDir);
  await fs.mkdir(parent, { recursive: true });
  const staging = path.join(parent, `.${path.basename(bundleDir)}.tmp-${randomUUID()}`);
  try {
    for (const [sha, bytes] of sortedEntries(objects)) {
      const file = path.join(staging, 'objects', sha);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    }
    for (const [sha, bytes] of sortedEntries(descriptors)) {
      const file = path.join(staging, 'releases', `${sha}.json`);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    }
    await fs.writeFile(
      path.join(staging, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`
    );
    await fs.rename(staging, bundleDir);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return manifest;
}

export type ImportedRuntimeLocalBundle = {
  manifest: RuntimeLocalBundleManifest;
  vars: RuntimeLocalBundleVars;
  descriptorHashes: RuntimeLocalBundleDescriptors;
  declaredDeviation: RuntimeLocalBundleDeviation;
};

export async function readRuntimeLocalBundleManifest(
  bundleDir: string,
  lane?: unknown
): Promise<RuntimeLocalBundleManifest> {
  const manifestBytes = await readBundleFile(
    path.join(path.resolve(bundleDir), 'manifest.json'),
    'manifest.json',
    { maxBytes: RUNTIME_LOCAL_BUNDLE_METADATA_MAX_BYTES }
  );
  return parseRuntimeLocalBundleManifest(new TextDecoder().decode(manifestBytes), lane);
}

export async function importRuntimeLocalBundle(input: {
  store: ArtifactObjectStore;
  bundleDir: string;
  lane?: unknown;
}): Promise<ImportedRuntimeLocalBundle> {
  const bundleDir = path.resolve(input.bundleDir);
  const manifest = await readRuntimeLocalBundleManifest(bundleDir, input.lane);

  const verifiedObjects = new Map<string, Uint8Array>();
  const verifiedDescriptors = new Map<string, Uint8Array>();
  for (const release of manifest.releases) {
    const descriptorBytes = await readBundleFile(
      path.join(bundleDir, 'releases', `${release.descriptorSha256}.json`),
      `release descriptor ${release.descriptorSha256}`,
      { maxBytes: RUNTIME_LOCAL_BUNDLE_METADATA_MAX_BYTES }
    );
    const verified = verifyDescriptorBytes(release.descriptorSha256, descriptorBytes);
    const actualHarness = runtimeReleaseHarness(verified.descriptor);
    if (actualHarness !== release.harness)
      throw new Error(
        `Runtime local bundle release ${release.harness} contains a ${actualHarness} descriptor`
      );
    verifyReleaseMetadata(release, verified.descriptor);
    for (const artifact of verified.descriptor.artifacts) {
      const bytes = await readBundleFile(
        path.join(bundleDir, 'objects', artifact.sha256),
        `artifact ${artifact.role} payload ${artifact.sha256}`,
        { maxBytes: artifact.transferBytes, expectedBytes: artifact.transferBytes }
      );
      if (sha256(bytes) !== artifact.sha256)
        throw new Error(
          `Runtime local bundle artifact ${artifact.role} payload ${artifact.sha256} has the wrong digest`
        );
      verifiedObjects.set(artifact.sha256, bytes);
    }
    verifiedDescriptors.set(release.descriptorSha256, verified.bytes);
  }

  for (const [sha, bytes] of sortedEntries(verifiedObjects))
    await publishImmutableObject(
      input.store,
      runtimeArtifactObjectKey(sha),
      bytes,
      'application/zstd'
    );
  for (const [sha, bytes] of sortedEntries(verifiedDescriptors))
    await publishImmutableObject(
      input.store,
      runtimeArtifactReleaseKey(sha),
      bytes,
      'application/json'
    );

  const kilo = manifest.releases.find(release => release.harness === 'kilo');
  if (!kilo) throw new Error('Runtime local bundle is missing a kilo release');
  const kilo2 = manifest.releases.find(release => release.harness === 'kilo2');
  const descriptorHashes: RuntimeLocalBundleDescriptors = {
    kilo: kilo.descriptorSha256,
    ...(kilo2 ? { kilo2: kilo2.descriptorSha256 } : {}),
  };
  return {
    manifest,
    descriptorHashes,
    declaredDeviation: runtimeLocalBundleDeviationSchema.parse(
      RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION
    ),
    vars: {
      RUNTIME_STARTUP_MODE: 'downloaded',
      NATIVE_RUNTIME_IMAGE: 'runtime-free',
      RUNTIME_RELEASE_DESCRIPTOR: kilo.descriptorSha256,
      ...(kilo2 ? { RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2.descriptorSha256 } : {}),
    },
  };
}

export function expectedSandboxRuntimeVersions(
  manifest: RuntimeLocalBundleManifest,
  harness: RuntimeHarness = 'kilo'
): { kiloCliVersion: string; wrapperVersion: string } {
  const release = manifest.releases.find(candidate => candidate.harness === harness);
  if (!release) throw new Error(`Runtime local bundle has no ${harness} release`);
  return {
    kiloCliVersion: release.observedCliVersion,
    wrapperVersion: release.wrapperVersion,
  };
}

export function defaultRuntimeStateRoot(packageRoot: string): string {
  return path.join(packageRoot, '.wrangler/state');
}

export function defaultRuntimeVarsPath(packageRoot: string): string {
  return path.join(packageRoot, '.wrangler', RUNTIME_LOCAL_VARS_FILE);
}

export function runtimeStateRootVarsPath(stateRoot: string): string {
  return path.join(stateRoot, RUNTIME_LOCAL_VARS_FILE);
}

export function runtimeStateRootMetadataPath(stateRoot: string): string {
  return path.join(stateRoot, RUNTIME_LOCAL_BUNDLE_METADATA_FILE);
}

export async function readRuntimeLocalBundleStateMetadata(
  stateRoot: string
): Promise<RuntimeLocalBundleStateMetadata> {
  const filePath = runtimeStateRootMetadataPath(path.resolve(stateRoot));
  return parseRuntimeLocalBundleStateMetadata(await fs.readFile(filePath, 'utf8'));
}

export async function readRuntimeLocalStateVars(input: {
  packageRoot: string;
  stateRoot: string;
}): Promise<RuntimeLocalBundleVars> {
  const stateRoot = path.resolve(input.stateRoot);
  const candidates =
    stateRoot === path.resolve(defaultRuntimeStateRoot(input.packageRoot))
      ? [defaultRuntimeVarsPath(input.packageRoot), runtimeStateRootVarsPath(stateRoot)]
      : [runtimeStateRootVarsPath(stateRoot)];
  for (const candidate of candidates) {
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(candidate, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`Runtime local vars file is invalid: ${candidate}`);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error(`Runtime local vars file is invalid: ${candidate}`);
    const record = raw as Record<string, unknown>;
    const kilo = record.RUNTIME_RELEASE_DESCRIPTOR;
    if (typeof kilo !== 'string' || !SHA256_PATTERN.test(kilo))
      throw new Error(
        `Runtime local vars file is missing RUNTIME_RELEASE_DESCRIPTOR: ${candidate}`
      );
    const kilo2 = record.RUNTIME_RELEASE_DESCRIPTOR_KILO2;
    if (kilo2 !== undefined && (typeof kilo2 !== 'string' || !SHA256_PATTERN.test(kilo2)))
      throw new Error(
        `Runtime local vars file has an invalid RUNTIME_RELEASE_DESCRIPTOR_KILO2: ${candidate}`
      );
    return {
      RUNTIME_STARTUP_MODE: 'downloaded',
      NATIVE_RUNTIME_IMAGE: 'runtime-free',
      RUNTIME_RELEASE_DESCRIPTOR: kilo,
      ...(kilo2 === undefined ? {} : { RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2 }),
    };
  }
  throw new Error(
    `Runtime local vars are missing for state root ${stateRoot}; publish or import a runtime bundle first`
  );
}

type AtomicFileWrite = { filePath: string; contents: string };

async function readExistingFile(filePath: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function replaceFileContents(filePath: string, contents: string | Buffer): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(filePath)}.tmp-${randomUUID()}`);
  try {
    await fs.writeFile(tempPath, contents);
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeFilesAtomically(writes: AtomicFileWrite[]): Promise<void> {
  const staged: Array<{
    write: AtomicFileWrite;
    tempPath: string | undefined;
    previous: Buffer | null;
  }> = [];
  try {
    for (const write of writes) {
      const directory = path.dirname(write.filePath);
      await fs.mkdir(directory, { recursive: true });
      const previous = await readExistingFile(write.filePath);
      const tempPath = path.join(
        directory,
        `.${path.basename(write.filePath)}.tmp-${randomUUID()}`
      );
      staged.push({ write, tempPath, previous });
      await fs.writeFile(tempPath, write.contents);
    }
    const committed: typeof staged = [];
    try {
      for (const item of staged) {
        if (item.tempPath === undefined) continue;
        await fs.rename(item.tempPath, item.write.filePath);
        item.tempPath = undefined;
        committed.push(item);
      }
    } catch (error) {
      for (const item of committed.reverse()) {
        if (item.previous === null)
          await fs.rm(item.write.filePath, { force: true }).catch(() => undefined);
        else await replaceFileContents(item.write.filePath, item.previous).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    await Promise.all(
      staged
        .filter((item): item is typeof item & { tempPath: string } => item.tempPath !== undefined)
        .map(item => fs.rm(item.tempPath, { force: true }).catch(() => undefined))
    );
  }
}

export async function writeRuntimeLocalBundleState(input: {
  packageRoot: string;
  stateRoot: string;
  manifest: RuntimeLocalBundleManifest;
  vars: RuntimeLocalBundleVars;
}): Promise<RuntimeLocalBundleStateMetadata> {
  const stateRoot = path.resolve(input.stateRoot);
  const varsText = JSON.stringify(input.vars);
  const metadata = runtimeLocalBundleStateMetadataSchema.parse({
    metadataFormat: RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
    manifest: input.manifest,
    declaredDeviation: RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
  });
  const writes: AtomicFileWrite[] = [
    { filePath: runtimeStateRootVarsPath(stateRoot), contents: varsText },
  ];
  if (stateRoot === path.resolve(defaultRuntimeStateRoot(input.packageRoot)))
    writes.push({ filePath: defaultRuntimeVarsPath(input.packageRoot), contents: varsText });
  writes.push({
    filePath: runtimeStateRootMetadataPath(stateRoot),
    contents: `${JSON.stringify(metadata, null, 2)}\n`,
  });
  await writeFilesAtomically(writes);
  return metadata;
}

export async function writeRuntimeLocalPublicationState(input: {
  packageRoot: string;
  stateRoot: string;
  vars: RuntimeLocalBundleVars;
}): Promise<void> {
  const stateRoot = path.resolve(input.stateRoot);
  const varsText = JSON.stringify(input.vars);
  const writes: AtomicFileWrite[] = [
    { filePath: runtimeStateRootVarsPath(stateRoot), contents: varsText },
  ];
  if (stateRoot === path.resolve(defaultRuntimeStateRoot(input.packageRoot)))
    writes.push({ filePath: defaultRuntimeVarsPath(input.packageRoot), contents: varsText });
  await writeFilesAtomically(writes);
  await fs.rm(runtimeStateRootMetadataPath(stateRoot), { force: true });
}

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function requiredArg(argv: string[], name: string): string {
  const value = argValue(argv, name);
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv;
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (command !== 'export' && command !== 'import')
    throw new Error(
      'usage: runtime-local-bundle.ts <export|import> --bundle <directory> [--state-root <directory>] [--sandbox-revision <revision>] [--lane local]'
    );
  const stateRootArg = argValue(rest, '--state-root');
  const stateRoot =
    stateRootArg === undefined
      ? path.resolve(defaultRuntimeStateRoot(packageRoot))
      : path.resolve(stateRootArg);
  const bundleDir = path.resolve(requiredArg(rest, '--bundle'));
  const lane = argValue(rest, '--lane') ?? RUNTIME_LOCAL_BUNDLE_LANE;
  const localTarget = await localR2ArtifactStore(packageRoot, { stateRoot });
  try {
    if (command === 'export') {
      const sandboxRevision = requiredArg(rest, '--sandbox-revision');
      const wrapperVersion = argValue(rest, '--wrapper-version') ?? WRAPPER_VERSION;
      const vars = await readRuntimeLocalStateVars({ packageRoot, stateRoot });
      const manifest = await exportRuntimeLocalBundle({
        store: localTarget.store,
        bundleDir,
        descriptors: {
          kilo: vars.RUNTIME_RELEASE_DESCRIPTOR,
          ...(vars.RUNTIME_RELEASE_DESCRIPTOR_KILO2
            ? { kilo2: vars.RUNTIME_RELEASE_DESCRIPTOR_KILO2 }
            : {}),
        },
        sandboxRevision,
        wrapperVersion,
        lane,
      });
      console.log(JSON.stringify({ bundleDir, manifest }, null, 2));
      return;
    }
    const imported = await importRuntimeLocalBundle({
      store: localTarget.store,
      bundleDir,
      lane,
    });
    await writeRuntimeLocalBundleState({
      packageRoot,
      stateRoot,
      manifest: imported.manifest,
      vars: imported.vars,
    });
    console.log(
      JSON.stringify(
        {
          stateRoot,
          sandboxRevision: imported.manifest.sandboxRevision,
          vars: imported.vars,
          declaredDeviation: imported.declaredDeviation,
        },
        null,
        2
      )
    );
  } finally {
    await localTarget.dispose();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();

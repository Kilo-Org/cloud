import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { shellQuote } from '../src/kilo/utils.js';
import { FRESH_ALLOCATION_VERSION } from '../src/shared/control-plane-runtime-contract.js';
import {
  RUNTIME_ARTIFACT_HTTP_PREFIX,
  parseRuntimeRelease,
  runtimeReleaseHarness,
  serializeRuntimeRelease,
  type RuntimeReleaseDescriptor,
} from '../src/sandbox-control/runtime-release.js';
import {
  runtimeArtifactObjectKey,
  runtimeArtifactReleaseKey,
} from '../src/sandbox-control/runtime-artifact-keys.js';
import {
  invalidateRuntimeReleaseCache,
  loadRuntimeRelease,
} from '../src/sandbox-control/runtime-release-loader.js';
import { loadFreshAllocationRelease } from '../src/sandbox-control/downloaded-startup.js';
import { renderRuntimeBootstrap } from '../src/sandbox-control/runtime-bootstrap.js';
import { selectStartup } from '../src/sandbox-control/startup-selection.js';
import type { AgentSandboxProvider } from '../src/types.js';
import { publishImmutableObject, sha256 } from './runtime-publication.js';
import { verifyStoredRuntime } from './runtime-handoff.js';
import { localR2ArtifactStore } from './runtime-publish-store.js';
import { selectRuntimeTarget } from './runtime-target.js';
import {
  RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
  RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
  importRuntimeLocalBundle,
  readRuntimeLocalBundleManifest,
  readRuntimeLocalBundleStateMetadata,
  readRuntimeLocalStateVars,
  runtimeStateRootMetadataPath,
  runtimeStateRootVarsPath,
  writeRuntimeLocalBundleState,
  type RuntimeLocalBundleManifest,
  type RuntimeLocalBundleRelease,
  type RuntimeLocalBundleStateMetadata,
  type RuntimeLocalBundleVars,
} from './runtime-local-bundle.js';

const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const startupProviders: readonly AgentSandboxProvider[] = ['cloudflare-containers', 'aws-ec2'];
const verificationOrigin = 'http://127.0.0.1:8794';

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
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

function verifyBootstrap(input: {
  descriptor: RuntimeReleaseDescriptor;
  descriptorHash: string;
  deadlineAt: number;
}) {
  const bootstrap = renderRuntimeBootstrap({
    descriptor: new TextDecoder().decode(serializeRuntimeRelease(input.descriptor)),
    artifactBaseUrl: new URL(RUNTIME_ARTIFACT_HTTP_PREFIX, verificationOrigin).toString(),
    reportUrl: new URL(
      `/sandbox-control/local-runtime-bundle-check/${input.descriptorHash}/startup-failure`,
      verificationOrigin
    ).toString(),
    allocationId: 'local-runtime-bundle-check',
    grant: '',
    deadlineAt: input.deadlineAt,
  });
  check(
    bootstrap.argv[0] === '/bin/sh' && bootstrap.argv[1] === '-c' && bootstrap.argv.length === 3,
    'Downloaded startup bootstrap command shape changed'
  );
  check(bootstrap.deadlineAt === input.deadlineAt, 'Downloaded startup deadline changed');
  const lines = bootstrap.argv[2].split('\n');
  check(
    lines.some(line => line.startsWith('bootstrap_config=')),
    'Bootstrap lacks its bootstrap_config assignment'
  );
  const shellScript = lines.filter(line => !line.startsWith('bootstrap_config=')).join('\n');
  const preflightLine = shellScript.split('\n').find(line => line.startsWith('preflight_out=$('));
  const installLine = shellScript.split('\n').find(line => line.startsWith('install_out=$('));
  const probeLine = shellScript.split('\n').find(line => line.includes('"$cli_path"'));
  check(
    preflightLine !== undefined &&
      preflightLine.includes('KILO_RUNTIME_BOOTSTRAP="$bootstrap_config"') &&
      shellScript.includes('preflight) || preflight_rc=$?'),
    'Bootstrap preflight does not invoke the production installer with the config'
  );
  check(
    installLine !== undefined &&
      installLine.includes('KILO_RUNTIME_BOOTSTRAP="$bootstrap_config"') &&
      shellScript.includes('install) || install_rc=$?'),
    'Bootstrap install does not invoke the production installer with the config'
  );
  check(
    shellScript.includes(
      'if (length !== artifact.transferBytes || hash(bytes) !== artifact.sha256)'
    ) && shellScript.includes('process.stdout.write(safePath(cli, C.descriptor.cliExecutable));'),
    'Production installer no longer verifies artifact transfer size/digest or returns the CLI path'
  );
  check(
    probeLine !== undefined &&
      probeLine.includes(shellQuote(input.descriptor.cliVersion)) &&
      probeLine.includes(shellQuote(String(input.deadlineAt))) &&
      shellScript.includes('spawnSync(cli,') &&
      shellScript.includes('if (result.status !== 0 || result.stdout.trim() !== version)'),
    'Production startup probe is missing its CLI version, deadline, or exact output check'
  );
}

function releaseEvidence(input: {
  release: RuntimeLocalBundleRelease;
  descriptor: RuntimeReleaseDescriptor;
}) {
  return {
    harness: input.release.harness,
    descriptorSha256: input.release.descriptorSha256,
    cliVersion: input.descriptor.cliVersion,
    observedCliVersion: input.release.observedCliVersion,
    wrapperVersion: input.release.wrapperVersion,
    wrapperSdkVersion: input.descriptor.wrapperSdkVersion,
    protocol: input.descriptor.protocol,
    freshAllocation: input.descriptor.freshAllocation === FRESH_ALLOCATION_VERSION,
    artifacts: input.descriptor.artifacts.map(artifact => ({
      role: artifact.role,
      sha256: artifact.sha256,
      transferBytes: artifact.transferBytes,
    })),
  };
}

async function verifyRelease(input: {
  store: Awaited<ReturnType<typeof localR2ArtifactStore>>['store'];
  bucket: R2Bucket;
  release: RuntimeLocalBundleRelease;
}) {
  const { store, bucket, release } = input;
  const releaseKey = runtimeArtifactReleaseKey(release.descriptorSha256);
  const descriptorBytes = await store.getBytes(releaseKey);
  check(descriptorBytes !== null, `Imported descriptor ${release.descriptorSha256} is missing`);
  const storedRelease = await publishImmutableObject(
    store,
    releaseKey,
    descriptorBytes,
    'application/json'
  );
  check(
    !storedRelease.created &&
      storedRelease.sha256 === release.descriptorSha256 &&
      storedRelease.size === descriptorBytes.byteLength,
    `Imported descriptor ${release.descriptorSha256} did not verify as an existing immutable object`
  );
  const descriptor = parseRuntimeRelease(descriptorBytes);
  check(
    sha256(serializeRuntimeRelease(descriptor)) === release.descriptorSha256,
    `Imported descriptor ${release.descriptorSha256} is not canonical`
  );
  const verified = await verifyStoredRuntime(store, release.descriptorSha256);
  check(
    isDeepStrictEqual(verified, descriptor),
    `Imported descriptor ${release.descriptorSha256} changed after stored verification`
  );
  check(
    runtimeReleaseHarness(descriptor) === release.harness &&
      descriptor.cliVersion === release.cliVersion &&
      descriptor.wrapperSdkVersion === release.wrapperSdkVersion &&
      descriptor.protocol === release.protocol,
    `Imported descriptor ${release.descriptorSha256} does not match bundle metadata`
  );

  for (const artifact of descriptor.artifacts) {
    const objectKey = runtimeArtifactObjectKey(artifact.sha256);
    const bytes = await store.getBytes(objectKey);
    check(
      bytes !== null &&
        bytes.byteLength === artifact.transferBytes &&
        sha256(bytes) === artifact.sha256,
      `Imported artifact ${artifact.role} ${artifact.sha256} is missing or corrupt`
    );
    const storedArtifact = await publishImmutableObject(
      store,
      objectKey,
      bytes,
      'application/zstd'
    );
    check(
      !storedArtifact.created &&
        storedArtifact.sha256 === artifact.sha256 &&
        storedArtifact.size === artifact.transferBytes,
      `Imported artifact ${artifact.role} ${artifact.sha256} did not verify as an existing immutable object`
    );
  }

  invalidateRuntimeReleaseCache();
  const loaded = await loadRuntimeRelease(release.descriptorSha256, bucket);
  check(
    isDeepStrictEqual(loaded, descriptor),
    `Production loader changed descriptor ${release.descriptorSha256}`
  );
  const fresh = await loadFreshAllocationRelease(release.descriptorSha256, bucket, release.harness);
  check(
    isDeepStrictEqual(fresh, descriptor),
    `Fresh-allocation loader changed descriptor ${release.descriptorSha256}`
  );
  return descriptor;
}

function verifyStartup(input: {
  vars: RuntimeLocalBundleVars;
  release: RuntimeLocalBundleRelease;
  descriptor: RuntimeReleaseDescriptor;
  now: number;
}) {
  for (const provider of startupProviders) {
    const selection = selectStartup(input.vars, provider, undefined, input.release.harness);
    check(
      selection.mode === 'downloaded' &&
        selection.image === 'runtime-free' &&
        selection.descriptor === input.release.descriptorSha256,
      `Startup selection for ${provider}/${input.release.harness} did not select the imported downloaded runtime-free release`
    );
  }
  verifyBootstrap({
    descriptor: input.descriptor,
    descriptorHash: input.release.descriptorSha256,
    deadlineAt: input.now + 60_000,
  });
}

async function verifyRoot(input: {
  bundleDir: string;
  expectedManifest: RuntimeLocalBundleManifest;
  packageRoot: string;
  stateRoot: string;
  now: number;
}) {
  const target = await localR2ArtifactStore(input.packageRoot, { stateRoot: input.stateRoot });
  try {
    const imported = await importRuntimeLocalBundle({
      store: target.store,
      bundleDir: input.bundleDir,
    });
    check(
      isDeepStrictEqual(imported.manifest, input.expectedManifest),
      'Imported manifest does not match the bundle manifest'
    );
    check(
      isDeepStrictEqual(imported.declaredDeviation, RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION),
      'Import did not return the declared local-only packaging deviation'
    );
    const writtenMetadata = await writeRuntimeLocalBundleState({
      packageRoot: input.packageRoot,
      stateRoot: input.stateRoot,
      manifest: imported.manifest,
      vars: imported.vars,
    });
    const metadata = await readRuntimeLocalBundleStateMetadata(input.stateRoot);
    check(
      isDeepStrictEqual(metadata, writtenMetadata) &&
        metadata.metadataFormat === RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT &&
        isDeepStrictEqual(metadata.manifest, input.expectedManifest) &&
        isDeepStrictEqual(metadata.declaredDeviation, RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION),
      'Local state metadata does not record the manifest and declared packaging deviation'
    );
    const rawMetadata = JSON.parse(
      await fs.readFile(runtimeStateRootMetadataPath(input.stateRoot), 'utf8')
    ) as RuntimeLocalBundleStateMetadata;
    check(
      isDeepStrictEqual(rawMetadata, metadata),
      'Local state metadata file differs from the validated metadata'
    );
    const vars = await readRuntimeLocalStateVars({
      packageRoot: input.packageRoot,
      stateRoot: input.stateRoot,
    });
    const rawVars: unknown = JSON.parse(
      await fs.readFile(runtimeStateRootVarsPath(input.stateRoot), 'utf8')
    );
    check(
      typeof rawVars === 'object' &&
        rawVars !== null &&
        !Array.isArray(rawVars) &&
        isDeepStrictEqual(rawVars, imported.vars) &&
        (rawVars as Record<string, unknown>).RUNTIME_STARTUP_MODE === 'downloaded' &&
        (rawVars as Record<string, unknown>).NATIVE_RUNTIME_IMAGE === 'runtime-free' &&
        isDeepStrictEqual(vars, imported.vars),
      'Local state vars file does not select the downloaded runtime-free runtime'
    );

    const releases = [];
    for (const release of imported.manifest.releases) {
      const descriptor = await verifyRelease({
        store: target.store,
        bucket: target.bucket,
        release,
      });
      verifyStartup({
        vars,
        release,
        descriptor,
        now: input.now,
      });
      releases.push(releaseEvidence({ release, descriptor }));
    }
    return {
      vars,
      releases,
      metadata,
      descriptorHashes: imported.descriptorHashes,
    };
  } finally {
    await target.dispose();
  }
}

async function verifyProductionDefaults(manifestBytes: Uint8Array) {
  const raw: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
  const selected = ['production', 'dev', 'isolated'].map(environment => {
    const target = selectRuntimeTarget(raw, environment);
    check(
      target.mode === 'downloaded' && target.image === 'runtime-free',
      `Runtime target ${environment} is not downloaded/runtime-free`
    );
    return { environment, mode: target.mode, image: target.image };
  });
  return selected;
}

export async function verifyRuntimeLocalBundle(input: {
  bundleDir: string;
  packageRoot?: string;
  now?: number;
}) {
  const packageRoot = path.resolve(input.packageRoot ?? serviceRoot);
  const bundleDir = path.resolve(input.bundleDir);
  const manifest = await readRuntimeLocalBundleManifest(bundleDir);
  const verificationNow = input.now ?? Date.now();
  const productionManifestPath = path.join(packageRoot, 'runtime-targets.json');
  const productionManifestBefore = await fs.readFile(productionManifestPath);
  const defaults = await verifyProductionDefaults(productionManifestBefore);

  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-local-bundle-check-'));
  const rootA = path.join(parent, 'root-a');
  const rootB = path.join(parent, 'root-b');
  let verified: {
    declaredDeviation: RuntimeLocalBundleStateMetadata['declaredDeviation'];
    bundle: { sandboxRevision: string; releases: ReturnType<typeof releaseEvidence>[] };
    verification: Record<string, unknown>;
  };
  try {
    const first = await verifyRoot({
      bundleDir,
      expectedManifest: manifest,
      packageRoot,
      stateRoot: rootA,
      now: verificationNow,
    });
    const second = await verifyRoot({
      bundleDir,
      expectedManifest: manifest,
      packageRoot,
      stateRoot: rootB,
      now: verificationNow,
    });
    const productionManifestAfter = await fs.readFile(productionManifestPath);
    check(
      productionManifestAfter.equals(productionManifestBefore),
      'Local bundle verification changed the production manifest'
    );
    check(
      isDeepStrictEqual(first.releases, second.releases) &&
        isDeepStrictEqual(first.metadata, second.metadata) &&
        isDeepStrictEqual(first.vars, second.vars) &&
        isDeepStrictEqual(first.descriptorHashes, second.descriptorHashes),
      'Fresh local roots do not match after importing the same bundle'
    );

    await fs.rm(rootA, { recursive: true, force: true });
    await fs.rm(rootB, { recursive: true, force: true });
    check(
      !(await pathExists(rootA)) && !(await pathExists(rootB)),
      'Owned-root cleanup left a root behind'
    );
    verified = {
      declaredDeviation: first.metadata.declaredDeviation,
      bundle: {
        sandboxRevision: manifest.sandboxRevision,
        releases: first.releases,
      },
      verification: {
        freshLocalRoots: 2,
        immutablePublication: {
          verified: true,
          function: 'publishImmutableObject',
          existingDescriptorAndObjectKeys: true,
          storedByteReverification: true,
        },
        payloadIntegrity: {
          verified: true,
          functions: ['verifyStoredRuntime'],
          sizes: true,
          digests: true,
        },
        loader: {
          verified: true,
          functions: ['loadRuntimeRelease', 'loadFreshAllocationRelease'],
          descriptorIdentity: true,
          artifactSizes: true,
        },
        downloadedStartup: {
          verified: true,
          mode: 'downloaded',
          image: 'runtime-free',
          providers: startupProviders,
          freshAllocation: true,
          bootstrapRendered: true,
          grantMinted: false,
        },
        productionDefaults: {
          targets: defaults,
          productionManifestUnchanged: true,
        },
        stateMetadata: {
          metadataFormat: RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
          declaredDeviationRecorded: true,
        },
      },
    };
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
  check(!(await pathExists(parent)), 'Owned temporary workspace was not removed');
  return {
    check: 'runtime-local-bundle-production-path',
    ...verified,
    cleanup: { ownedRootsRemoved: 2, temporaryWorkspaceRemoved: true },
  };
}

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const bundleArg = argValue(argv, '--bundle');
  if (!bundleArg)
    throw new Error(
      'usage: check-runtime-local-bundle.ts --bundle <directory> (imports into two temporary local roots and verifies the production publication, loader and downloaded-startup paths)'
    );
  console.log(JSON.stringify(await verifyRuntimeLocalBundle({ bundleDir: bundleArg }), null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();

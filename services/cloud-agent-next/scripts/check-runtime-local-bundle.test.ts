import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FRESH_ALLOCATION_VERSION } from '../src/shared/control-plane-runtime-contract.js';
import type { ArtifactObjectStore } from '../src/sandbox-control/runtime-artifact-keys.js';
import type * as RuntimePublishStore from './runtime-publish-store.js';
import { fixtureRuntime } from '../test/runtime-installer/fixtures.js';
import { publishRuntimeRelease } from './publish-runtime.js';
import { verifyRuntimeLocalBundle } from './check-runtime-local-bundle.js';
import { localR2ArtifactStore } from './runtime-publish-store.js';
import {
  RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
  exportRuntimeLocalBundle,
} from './runtime-local-bundle.js';

vi.mock('./runtime-publish-store.js', async importOriginal => {
  const actual = await importOriginal<typeof RuntimePublishStore>();
  return { ...actual, localR2ArtifactStore: vi.fn(actual.localR2ArtifactStore) };
});

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))
  );
});

function memoryStore() {
  const objects = new Map<string, Uint8Array>();
  const store: ArtifactObjectStore = {
    async putIfAbsent(key, bytes) {
      if (objects.has(key)) return false;
      objects.set(key, bytes.slice());
      return true;
    },
    async getBytes(key) {
      const bytes = objects.get(key);
      return bytes === undefined ? null : bytes.slice();
    },
  };
  return { objects, store };
}

async function verifiedBundle() {
  const kilo = await fixtureRuntime('B', 'B', {
    freshAllocation: FRESH_ALLOCATION_VERSION,
  });
  const kilo2 = await fixtureRuntime('A', 'B', {
    cliExecutable: 'package/bin/kilo2',
    freshAllocation: FRESH_ALLOCATION_VERSION,
  });
  const { store } = memoryStore();
  const kiloPublished = await publishRuntimeRelease(store, kilo);
  const kilo2Published = await publishRuntimeRelease(store, kilo2);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-bundle-check-test-'));
  temporary.push(directory);
  const bundleDir = path.join(directory, 'bundle');
  const manifest = await exportRuntimeLocalBundle({
    store,
    bundleDir,
    descriptors: {
      kilo: kiloPublished.descriptor.sha256,
      kilo2: kilo2Published.descriptor.sha256,
    },
    sandboxRevision: 'sandbox-rev-check',
    wrapperVersion: '9.9.9',
  });
  return { bundleDir, manifest, kilo, kilo2 };
}

describe('local runtime bundle production-path check', () => {
  it(
    'imports one bundle into two fresh local roots and verifies publication, loader and downloaded startup',
    { timeout: 60_000 },
    async () => {
      const bundle = await verifiedBundle();
      const unrelatedRoot = path.join(path.dirname(bundle.bundleDir), 'unrelated-root');
      await fs.mkdir(unrelatedRoot);
      await fs.writeFile(path.join(unrelatedRoot, 'sentinel'), 'keep');
      const evidence = await verifyRuntimeLocalBundle({ bundleDir: bundle.bundleDir });
      await expect(fs.readFile(path.join(unrelatedRoot, 'sentinel'), 'utf8')).resolves.toBe('keep');
      expect(evidence.declaredDeviation).toEqual(RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION);
      expect(evidence.bundle).toEqual({
        sandboxRevision: 'sandbox-rev-check',
        releases: [
          {
            harness: 'kilo',
            descriptorSha256: bundle.manifest.releases[0]?.descriptorSha256,
            cliVersion: '2.0.0',
            observedCliVersion: '2.0.0',
            wrapperVersion: '9.9.9',
            wrapperSdkVersion: bundle.kilo.descriptor.wrapperSdkVersion,
            protocol: bundle.kilo.descriptor.protocol,
            freshAllocation: true,
            artifacts: bundle.kilo.descriptor.artifacts.map(artifact => ({
              role: artifact.role,
              sha256: artifact.sha256,
              transferBytes: artifact.transferBytes,
            })),
          },
          {
            harness: 'kilo2',
            descriptorSha256: bundle.manifest.releases[1]?.descriptorSha256,
            cliVersion: '1.0.0',
            observedCliVersion: '1.0.0',
            wrapperVersion: '9.9.9',
            wrapperSdkVersion: bundle.kilo2.descriptor.wrapperSdkVersion,
            protocol: bundle.kilo2.descriptor.protocol,
            freshAllocation: true,
            artifacts: bundle.kilo2.descriptor.artifacts.map(artifact => ({
              role: artifact.role,
              sha256: artifact.sha256,
              transferBytes: artifact.transferBytes,
            })),
          },
        ],
      });
      expect(evidence.verification).toEqual({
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
          providers: ['cloudflare-containers', 'aws-ec2'],
          freshAllocation: true,
          bootstrapRendered: true,
          grantMinted: false,
        },
        productionDefaults: {
          targets: [
            { environment: 'production', mode: 'downloaded', image: 'runtime-free' },
            { environment: 'dev', mode: 'downloaded', image: 'runtime-free' },
            { environment: 'isolated', mode: 'downloaded', image: 'runtime-free' },
          ],
          productionManifestUnchanged: true,
        },
        stateMetadata: {
          metadataFormat: 1,
          declaredDeviationRecorded: true,
        },
      });
      expect(evidence.cleanup).toEqual({ ownedRootsRemoved: 2, temporaryWorkspaceRemoved: true });
    }
  );

  it('rejects a non-local bundle before creating local roots', async () => {
    const bundle = await verifiedBundle();
    const manifestPath = path.join(bundle.bundleDir, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, lane: 'cloud' }));
    vi.mocked(localR2ArtifactStore).mockClear();
    await expect(verifyRuntimeLocalBundle({ bundleDir: bundle.bundleDir })).rejects.toThrow(
      /Unsupported runtime local bundle lane: cloud/
    );
    expect(localR2ArtifactStore).not.toHaveBeenCalled();
  });

  it('rejects a non-regular manifest before creating local roots', async () => {
    const bundle = await verifiedBundle();
    const manifestPath = path.join(bundle.bundleDir, 'manifest.json');
    const regularPath = path.join(bundle.bundleDir, 'manifest-regular.json');
    await fs.rename(manifestPath, regularPath);
    await fs.symlink(regularPath, manifestPath);
    vi.mocked(localR2ArtifactStore).mockClear();
    await expect(verifyRuntimeLocalBundle({ bundleDir: bundle.bundleDir })).rejects.toThrow(
      /manifest\.json is not a regular file/
    );
    expect(localR2ArtifactStore).not.toHaveBeenCalled();
  });
});

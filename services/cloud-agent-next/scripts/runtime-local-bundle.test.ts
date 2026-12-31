import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureRuntime } from '../test/runtime-installer/fixtures.js';
import {
  runtimeArtifactObjectKey,
  runtimeArtifactReleaseKey,
  type ArtifactObjectStore,
} from '../src/sandbox-control/runtime-artifact-keys.js';
import { serializeRuntimeRelease } from '../src/sandbox-control/runtime-release.js';
import {
  RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
  RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
  defaultRuntimeStateRoot,
  defaultRuntimeVarsPath,
  expectedSandboxRuntimeVersions,
  exportRuntimeLocalBundle,
  importRuntimeLocalBundle,
  parseRuntimeLocalBundleManifest,
  parseRuntimeLocalBundleStateMetadata,
  readRuntimeLocalBundleStateMetadata,
  readRuntimeLocalStateVars,
  runtimeStateRootMetadataPath,
  runtimeStateRootVarsPath,
  sandboxObservedCliVersion,
  writeRuntimeLocalBundleState,
  writeRuntimeLocalPublicationState,
} from './runtime-local-bundle.js';
import { publishRuntimeRelease, sha256 } from './publish-runtime.js';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))
  );
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporary.push(directory);
  return directory;
}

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

async function publishedFixtures() {
  const kilo = await fixtureRuntime('B', 'B');
  const kilo2 = await fixtureRuntime('A', 'B', { cliExecutable: 'package/bin/kilo2' });
  const { objects, store } = memoryStore();
  const published = {
    kilo: await publishRuntimeRelease(store, kilo),
    kilo2: await publishRuntimeRelease(store, kilo2),
  };
  return {
    store,
    objects,
    kilo,
    kilo2,
    descriptors: {
      kilo: published.kilo.descriptor.sha256,
      kilo2: published.kilo2.descriptor.sha256,
    },
  };
}

async function exportedBundle(input?: {
  sandboxRevision?: string;
  wrapperVersion?: string;
  lane?: unknown;
}) {
  const fixtures = await publishedFixtures();
  const bundleDir = path.join(await tempDir('runtime-local-bundle-'), 'bundle');
  const manifest = await exportRuntimeLocalBundle({
    store: fixtures.store,
    bundleDir,
    descriptors: fixtures.descriptors,
    sandboxRevision: input?.sandboxRevision ?? 'sandbox-rev-1',
    wrapperVersion: input?.wrapperVersion ?? '9.9.9',
    ...(input && 'lane' in input ? { lane: input.lane } : {}),
  });
  return { ...fixtures, bundleDir, manifest };
}

describe('local runtime bundles', () => {
  it('exports verified payloads and imports them into two fresh stores from one bundle', async () => {
    const bundle = await exportedBundle();
    expect(bundle.manifest).toMatchObject({
      format: 1,
      lane: 'local',
      sandboxRevision: 'sandbox-rev-1',
    });
    expect(bundle.manifest.releases.map(release => release.harness)).toEqual(['kilo', 'kilo2']);
    expect(bundle.manifest.releases[0]).toMatchObject({
      cliVersion: '2.0.0',
      observedCliVersion: '2.0.0',
      wrapperVersion: '9.9.9',
      wrapperSdkVersion: bundle.kilo.descriptor.wrapperSdkVersion,
      protocol: bundle.kilo.descriptor.protocol,
    });
    expect(bundle.manifest.releases[1]).toMatchObject({
      cliVersion: '1.0.0',
      observedCliVersion: '1.0.0',
    });
    expect(expectedSandboxRuntimeVersions(bundle.manifest, 'kilo')).toEqual({
      kiloCliVersion: '2.0.0',
      wrapperVersion: '9.9.9',
    });

    const sharedControl = bundle.kilo.control.sha256;
    expect(bundle.kilo2.control.sha256).toBe(sharedControl);
    const exportedFiles = await fs.readdir(path.join(bundle.bundleDir, 'objects'));
    expect(exportedFiles.sort()).toEqual(
      [bundle.kilo.cli.sha256, bundle.kilo2.cli.sha256, sharedControl].sort()
    );
    const releaseFiles = await fs.readdir(path.join(bundle.bundleDir, 'releases'));
    expect(releaseFiles.sort()).toEqual(
      [`${bundle.descriptors.kilo}.json`, `${bundle.descriptors.kilo2}.json`].sort()
    );

    const first = memoryStore();
    const second = memoryStore();
    const importedFirst = await importRuntimeLocalBundle({
      store: first.store,
      bundleDir: bundle.bundleDir,
    });
    const importedSecond = await importRuntimeLocalBundle({
      store: second.store,
      bundleDir: bundle.bundleDir,
    });
    expect(importedSecond).toEqual(importedFirst);
    expect(importedFirst.vars).toEqual({
      RUNTIME_STARTUP_MODE: 'downloaded',
      NATIVE_RUNTIME_IMAGE: 'runtime-free',
      RUNTIME_RELEASE_DESCRIPTOR: bundle.descriptors.kilo,
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: bundle.descriptors.kilo2,
    });
    expect(importedFirst.descriptorHashes).toEqual(bundle.descriptors);
    expect(importedFirst.declaredDeviation).toEqual(RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION);
    expect(first.objects.size).toBe(5);
    expect([...first.objects.keys()].sort()).toEqual([...second.objects.keys()].sort());
    for (const [key, bytes] of second.objects) expect(first.objects.get(key)).toEqual(bytes);
    expect(await first.store.getBytes(runtimeArtifactObjectKey(bundle.kilo.cli.sha256))).toEqual(
      new Uint8Array(bundle.kilo.cli.bytes)
    );
    expect(await first.store.getBytes(runtimeArtifactReleaseKey(bundle.descriptors.kilo))).toEqual(
      serializeRuntimeRelease(bundle.kilo.descriptor)
    );

    const retry = await importRuntimeLocalBundle({
      store: first.store,
      bundleDir: bundle.bundleDir,
    });
    expect(retry).toEqual(importedFirst);
    expect(first.objects.size).toBe(5);
  });

  it('rejects tampered payloads, descriptors, and metadata before publishing', async () => {
    const cases: Array<{
      mutate: (bundle: Awaited<ReturnType<typeof exportedBundle>>) => Promise<void>;
      error: RegExp;
    }> = [
      {
        async mutate(bundle) {
          const file = path.join(bundle.bundleDir, 'objects', bundle.kilo.cli.sha256);
          const bytes = new Uint8Array(await fs.readFile(file));
          bytes[0] ^= 0xff;
          await fs.writeFile(file, bytes);
        },
        error: /has the wrong digest/,
      },
      {
        async mutate(bundle) {
          const file = path.join(bundle.bundleDir, 'releases', `${bundle.descriptors.kilo}.json`);
          const bytes = new Uint8Array(await fs.readFile(file));
          bytes[0] ^= 0xff;
          await fs.writeFile(file, bytes);
        },
        error: /descriptor .* has the wrong digest/,
      },
      {
        async mutate(bundle) {
          const file = path.join(bundle.bundleDir, 'manifest.json');
          const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as {
            releases: Array<{ cliVersion: string }>;
          };
          manifest.releases[0].cliVersion = '9.9.9';
          await fs.writeFile(file, JSON.stringify(manifest));
        },
        error: /version metadata .* does not match its descriptor/,
      },
      {
        async mutate(bundle) {
          await fs.rm(path.join(bundle.bundleDir, 'objects', bundle.kilo.control.sha256));
        },
        error: /missing artifact .* payload/,
      },
    ];
    for (const testCase of cases) {
      const bundle = await exportedBundle();
      await testCase.mutate(bundle);
      const target = memoryStore();
      await expect(
        importRuntimeLocalBundle({ store: target.store, bundleDir: bundle.bundleDir })
      ).rejects.toThrow(testCase.error);
      expect(target.objects.size).toBe(0);
    }
  });

  it('rejects wrong-sized, non-regular, and oversized bundle entries before publishing', async () => {
    const wrongSize = await exportedBundle();
    const cliPath = path.join(wrongSize.bundleDir, 'objects', wrongSize.kilo.cli.sha256);
    const original = await fs.readFile(cliPath);
    await fs.writeFile(cliPath, Buffer.concat([original, Buffer.from([0])]));
    const sizeTarget = memoryStore();
    await expect(
      importRuntimeLocalBundle({ store: sizeTarget.store, bundleDir: wrongSize.bundleDir })
    ).rejects.toThrow(/has the wrong size/);
    expect(sizeTarget.objects.size).toBe(0);

    const special = await exportedBundle();
    const specialPath = path.join(special.bundleDir, 'objects', special.kilo.control.sha256);
    const regularTarget = path.join(special.bundleDir, 'regular-control-copy');
    await fs.rename(specialPath, regularTarget);
    await fs.symlink(regularTarget, specialPath);
    const specialTarget = memoryStore();
    await expect(
      importRuntimeLocalBundle({ store: specialTarget.store, bundleDir: special.bundleDir })
    ).rejects.toThrow(/is not a regular file/);
    expect(specialTarget.objects.size).toBe(0);

    const oversized = await exportedBundle();
    await fs.writeFile(
      path.join(oversized.bundleDir, 'manifest.json'),
      Buffer.alloc(1024 * 1024 + 1, ' ')
    );
    await expect(
      importRuntimeLocalBundle({ store: memoryStore().store, bundleDir: oversized.bundleDir })
    ).rejects.toThrow(/exceeds the maximum size/);
  });

  it('rejects unsupported lanes, formats, revisions, and existing outputs', async () => {
    await expect(exportedBundle({ lane: 'deployed' })).rejects.toThrow(
      /Unsupported runtime local bundle lane: deployed/
    );
    await expect(exportedBundle({ sandboxRevision: '../client' })).rejects.toThrow(
      /sandbox revision must be a safe identifier/
    );
    const bundle = await exportedBundle();
    await expect(
      exportRuntimeLocalBundle({
        store: bundle.store,
        bundleDir: bundle.bundleDir,
        descriptors: bundle.descriptors,
        sandboxRevision: 'another',
      })
    ).rejects.toThrow(/output already exists/);

    const manifestPath = path.join(bundle.bundleDir, 'manifest.json');
    const original = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(manifestPath, JSON.stringify({ ...original, lane: 'cloud' }));
    await expect(
      importRuntimeLocalBundle({ store: memoryStore().store, bundleDir: bundle.bundleDir })
    ).rejects.toThrow(/Unsupported runtime local bundle lane: cloud/);
    expect(() => parseRuntimeLocalBundleManifest(JSON.stringify(original), 'cloud')).toThrow(
      /Unsupported runtime local bundle lane: cloud/
    );
    await fs.writeFile(manifestPath, JSON.stringify({ ...original, format: 2 }));
    await expect(
      importRuntimeLocalBundle({ store: memoryStore().store, bundleDir: bundle.bundleDir })
    ).rejects.toThrow(/Unsupported runtime local bundle format: 2/);
    await fs.writeFile(manifestPath, '{');
    await expect(
      importRuntimeLocalBundle({ store: memoryStore().store, bundleDir: bundle.bundleDir })
    ).rejects.toThrow(/not valid JSON/);
  });

  it('rejects corrupt or incomplete source stores during export', async () => {
    const fixtures = await publishedFixtures();
    const missing = memoryStore();
    await expect(
      exportRuntimeLocalBundle({
        store: missing.store,
        bundleDir: path.join(await tempDir('runtime-local-export-'), 'bundle'),
        descriptors: fixtures.descriptors,
        sandboxRevision: 'sandbox-rev-1',
      })
    ).rejects.toThrow(/missing from the source store/);

    const corrupted = memoryStore();
    for (const [key, value] of fixtures.objects) corrupted.objects.set(key, value);
    const objectKey = runtimeArtifactObjectKey(fixtures.kilo.cli.sha256);
    const corruptedBytes = corrupted.objects.get(objectKey)!.slice();
    corruptedBytes[0] ^= 0xff;
    corrupted.objects.set(objectKey, corruptedBytes);
    const bundleDir = path.join(await tempDir('runtime-local-export-'), 'bundle');
    await expect(
      exportRuntimeLocalBundle({
        store: corrupted.store,
        bundleDir,
        descriptors: fixtures.descriptors,
        sandboxRevision: 'sandbox-rev-1',
      })
    ).rejects.toThrow(/payload .* is corrupt/);
    await expect(fs.access(bundleDir)).rejects.toThrow();
  });

  it('writes state-root vars and metadata for fresh roots and default compatibility', async () => {
    const bundle = await exportedBundle({ sandboxRevision: 'sandbox-rev-state' });
    const stateRoot = await tempDir('runtime-local-state-');
    const imported = await importRuntimeLocalBundle({
      store: memoryStore().store,
      bundleDir: bundle.bundleDir,
    });
    await writeRuntimeLocalBundleState({
      packageRoot: await tempDir('runtime-local-package-'),
      stateRoot,
      manifest: imported.manifest,
      vars: imported.vars,
    });
    expect(JSON.parse(await fs.readFile(runtimeStateRootVarsPath(stateRoot), 'utf8'))).toEqual(
      imported.vars
    );
    const expectedMetadata = {
      metadataFormat: RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
      manifest: imported.manifest,
      declaredDeviation: RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
    };
    expect(JSON.parse(await fs.readFile(runtimeStateRootMetadataPath(stateRoot), 'utf8'))).toEqual(
      expectedMetadata
    );
    await expect(readRuntimeLocalBundleStateMetadata(stateRoot)).resolves.toEqual(expectedMetadata);
    expect(
      parseRuntimeLocalBundleStateMetadata(
        await fs.readFile(runtimeStateRootMetadataPath(stateRoot), 'utf8')
      )
    ).toEqual(expectedMetadata);
    expect(() =>
      parseRuntimeLocalBundleStateMetadata(
        JSON.stringify({
          metadataFormat: RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
          manifest: imported.manifest,
        })
      )
    ).toThrow(/declaredDeviation/);
    await expect(
      readRuntimeLocalStateVars({ packageRoot: await tempDir('unused-'), stateRoot })
    ).resolves.toEqual(imported.vars);

    const packageRoot = await tempDir('runtime-local-default-');
    const defaultStateRoot = defaultRuntimeStateRoot(packageRoot);
    await writeRuntimeLocalBundleState({
      packageRoot,
      stateRoot: defaultStateRoot,
      manifest: imported.manifest,
      vars: imported.vars,
    });
    expect(JSON.parse(await fs.readFile(defaultRuntimeVarsPath(packageRoot), 'utf8'))).toEqual(
      imported.vars
    );
    expect(
      JSON.parse(await fs.readFile(runtimeStateRootVarsPath(defaultStateRoot), 'utf8'))
    ).toEqual(imported.vars);
    await fs.rm(runtimeStateRootVarsPath(defaultStateRoot));
    await expect(
      readRuntimeLocalStateVars({ packageRoot, stateRoot: defaultStateRoot })
    ).resolves.toEqual(imported.vars);

    const staleVars = {
      RUNTIME_STARTUP_MODE: 'downloaded' as const,
      NATIVE_RUNTIME_IMAGE: 'runtime-free' as const,
      RUNTIME_RELEASE_DESCRIPTOR: '1'.repeat(64),
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: '2'.repeat(64),
    };
    const publishedVars = {
      RUNTIME_STARTUP_MODE: 'downloaded' as const,
      NATIVE_RUNTIME_IMAGE: 'runtime-free' as const,
      RUNTIME_RELEASE_DESCRIPTOR: '3'.repeat(64),
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: '4'.repeat(64),
    };
    await writeRuntimeLocalBundleState({
      packageRoot,
      stateRoot: defaultStateRoot,
      manifest: imported.manifest,
      vars: staleVars,
    });
    await fs.writeFile(defaultRuntimeVarsPath(packageRoot), JSON.stringify(publishedVars));
    await expect(
      readRuntimeLocalStateVars({ packageRoot, stateRoot: defaultStateRoot })
    ).resolves.toEqual(publishedVars);

    await writeRuntimeLocalBundleState({
      packageRoot,
      stateRoot: defaultStateRoot,
      manifest: imported.manifest,
      vars: staleVars,
    });
    await writeRuntimeLocalPublicationState({
      packageRoot,
      stateRoot: defaultStateRoot,
      vars: publishedVars,
    });
    expect(JSON.parse(await fs.readFile(defaultRuntimeVarsPath(packageRoot), 'utf8'))).toEqual(
      publishedVars
    );
    expect(
      JSON.parse(await fs.readFile(runtimeStateRootVarsPath(defaultStateRoot), 'utf8'))
    ).toEqual(publishedVars);
    await expect(fs.access(runtimeStateRootMetadataPath(defaultStateRoot))).rejects.toThrow();

    const customPackage = await tempDir('runtime-local-custom-');
    const customRoot = path.join(await tempDir('runtime-local-custom-root-'), 'state');
    await writeRuntimeLocalBundleState({
      packageRoot: customPackage,
      stateRoot: customRoot,
      manifest: imported.manifest,
      vars: staleVars,
    });
    await writeRuntimeLocalPublicationState({
      packageRoot: customPackage,
      stateRoot: customRoot,
      vars: publishedVars,
    });
    expect(JSON.parse(await fs.readFile(runtimeStateRootVarsPath(customRoot), 'utf8'))).toEqual(
      publishedVars
    );
    await expect(fs.access(runtimeStateRootMetadataPath(customRoot))).rejects.toThrow();
  });

  it('normalizes the expected observed kilo2 CLI version', () => {
    expect(sandboxObservedCliVersion('7.8.17')).toBe('7.8.17');
    expect(sandboxObservedCliVersion('kilo2 v0.0.0-v2-273')).toBe('0.0.0-v2-273');
    const manifest = parseRuntimeLocalBundleManifest(
      JSON.stringify({
        format: 1,
        lane: 'local',
        sandboxRevision: 'sandbox-rev-1',
        releases: [
          {
            harness: 'kilo',
            descriptorSha256: 'a'.repeat(64),
            cliVersion: '7.8.17',
            observedCliVersion: '7.8.17',
            wrapperVersion: '2.4.0',
            wrapperSdkVersion: '7.8.1',
            protocol: '1',
            artifacts: [
              { role: 'cli', sha256: 'b'.repeat(64), transferBytes: 10 },
              { role: 'control', sha256: 'c'.repeat(64), transferBytes: 20 },
            ],
          },
          {
            harness: 'kilo2',
            descriptorSha256: 'd'.repeat(64),
            cliVersion: 'kilo2 v0.0.0-v2-273',
            observedCliVersion: '0.0.0-v2-273',
            wrapperVersion: '2.4.0',
            wrapperSdkVersion: '7.8.1',
            protocol: '1',
            artifacts: [
              { role: 'cli', sha256: 'e'.repeat(64), transferBytes: 10 },
              { role: 'control', sha256: 'f'.repeat(64), transferBytes: 20 },
            ],
          },
        ],
      })
    );
    expect(expectedSandboxRuntimeVersions(manifest, 'kilo2')).toEqual({
      kiloCliVersion: '0.0.0-v2-273',
      wrapperVersion: '2.4.0',
    });
    expect(() =>
      parseRuntimeLocalBundleManifest(
        JSON.stringify({
          ...manifest,
          releases: manifest.releases.filter(release => release.harness === 'kilo2'),
        })
      )
    ).toThrow(/must carry a kilo release/);
  });

  it('records bundle digests that match the stored immutable keys', async () => {
    const bundle = await exportedBundle();
    const imported = await importRuntimeLocalBundle({
      store: memoryStore().store,
      bundleDir: bundle.bundleDir,
    });
    for (const release of imported.manifest.releases) {
      expect(release.descriptorSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(
        sha256(
          await fs.readFile(
            path.join(bundle.bundleDir, 'releases', `${release.descriptorSha256}.json`)
          )
        )
      ).toBe(release.descriptorSha256);
      for (const artifact of release.artifacts) {
        expect(
          sha256(await fs.readFile(path.join(bundle.bundleDir, 'objects', artifact.sha256)))
        ).toBe(artifact.sha256);
      }
    }
  });

  it('writes publication vars atomically and keeps prior files and metadata on failure', async () => {
    const { manifest } = await exportedBundle();
    const packageRoot = await tempDir('runtime-local-atomic-');
    const stateRoot = defaultRuntimeStateRoot(packageRoot);
    const oldVars = {
      RUNTIME_STARTUP_MODE: 'downloaded' as const,
      NATIVE_RUNTIME_IMAGE: 'runtime-free' as const,
      RUNTIME_RELEASE_DESCRIPTOR: '5'.repeat(64),
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: '6'.repeat(64),
    };
    const newVars = {
      RUNTIME_STARTUP_MODE: 'downloaded' as const,
      NATIVE_RUNTIME_IMAGE: 'runtime-free' as const,
      RUNTIME_RELEASE_DESCRIPTOR: '7'.repeat(64),
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: '8'.repeat(64),
    };
    await writeRuntimeLocalBundleState({
      packageRoot,
      stateRoot,
      manifest,
      vars: oldVars,
    });
    const defaultVarsPath = defaultRuntimeVarsPath(packageRoot);
    await fs.rm(defaultVarsPath);
    await fs.mkdir(defaultVarsPath);
    await expect(
      writeRuntimeLocalPublicationState({ packageRoot, stateRoot, vars: newVars })
    ).rejects.toThrow();
    expect(JSON.parse(await fs.readFile(runtimeStateRootVarsPath(stateRoot), 'utf8'))).toEqual(
      oldVars
    );
    expect(JSON.parse(await fs.readFile(runtimeStateRootMetadataPath(stateRoot), 'utf8'))).toEqual({
      metadataFormat: RUNTIME_LOCAL_BUNDLE_STATE_METADATA_FORMAT,
      manifest,
      declaredDeviation: RUNTIME_LOCAL_BUNDLE_DECLARED_DEVIATION,
    });
    expect((await fs.readdir(stateRoot)).filter(name => name.includes('.tmp-'))).toEqual([]);
    expect(
      (await fs.readdir(path.join(packageRoot, '.wrangler'))).filter(name => name.includes('.tmp-'))
    ).toEqual([]);

    await fs.rm(defaultVarsPath, { recursive: true, force: true });
    await writeRuntimeLocalPublicationState({ packageRoot, stateRoot, vars: newVars });
    expect(JSON.parse(await fs.readFile(runtimeStateRootVarsPath(stateRoot), 'utf8'))).toEqual(
      newVars
    );
    expect(JSON.parse(await fs.readFile(defaultVarsPath, 'utf8'))).toEqual(newVars);
    await expect(fs.access(runtimeStateRootMetadataPath(stateRoot))).rejects.toThrow();
    expect((await fs.readdir(stateRoot)).filter(name => name.includes('.tmp-'))).toEqual([]);
  });
});

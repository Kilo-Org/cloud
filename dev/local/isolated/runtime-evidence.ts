import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  readRuntimeLocalBundleStateMetadata,
  readRuntimeLocalStateVars,
} from '../../../services/cloud-agent-next/scripts/runtime-local-bundle';
import { localR2ArtifactStore } from '../../../services/cloud-agent-next/scripts/runtime-publish-store';
import {
  runtimeArtifactObjectKey,
  runtimeArtifactReleaseKey,
} from '../../../services/cloud-agent-next/src/sandbox-control/runtime-artifact-keys';
import type { BundleIdentity, IsolatedEnvironmentPlan } from './plan';
import type { SandboxStatus } from './product-session';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type ImportedRuntimeEvidence = {
  sandboxRevision: string;
  startupMode: 'downloaded';
  runtimeImage: 'runtime-free';
  descriptorSha256: string;
  cliVersion: string;
  observedCliVersion: string;
  wrapperVersion: string;
  cliDigest: string;
  wrapperDigest: string;
  storedDescriptorMatched: boolean;
  storedArtifactsMatched: boolean;
  objectBytes: { cli: number; wrapper: number };
};

export async function verifyImportedRuntimeState(input: {
  plan: IsolatedEnvironmentPlan;
  expectedBundle: BundleIdentity;
  verifyStoredObjects?: boolean;
}): Promise<ImportedRuntimeEvidence> {
  const packageRoot = join(input.plan.worktreeRoot, 'services', 'cloud-agent-next');
  const metadata = await readRuntimeLocalBundleStateMetadata(input.plan.runtimeStateRoot);
  const vars = await readRuntimeLocalStateVars({
    packageRoot,
    stateRoot: input.plan.runtimeStateRoot,
  });
  assert.equal(metadata.manifest.sandboxRevision, input.expectedBundle.sandboxRevision);
  assert.equal(
    vars.RUNTIME_RELEASE_DESCRIPTOR,
    metadata.manifest.releases.find(release => release.harness === 'kilo')?.descriptorSha256
  );
  assert.equal(vars.RUNTIME_STARTUP_MODE, 'downloaded');
  assert.equal(vars.NATIVE_RUNTIME_IMAGE, 'runtime-free');

  const expectedKilo = input.expectedBundle.releases.find(release => release.harness === 'kilo');
  const importedKilo = metadata.manifest.releases.find(release => release.harness === 'kilo');
  assert.ok(expectedKilo, 'verified bundle must include a kilo release');
  assert.ok(importedKilo, 'imported runtime state must include a kilo release');
  assert.equal(vars.RUNTIME_RELEASE_DESCRIPTOR, importedKilo.descriptorSha256);
  assert.equal(importedKilo.descriptorSha256, expectedKilo.descriptorSha256);
  assert.equal(importedKilo.cliVersion, expectedKilo.cliVersion);
  assert.equal(importedKilo.observedCliVersion, expectedKilo.observedCliVersion);
  assert.equal(importedKilo.wrapperVersion, expectedKilo.wrapperVersion);
  assert.equal(importedKilo.artifacts.length, 2);
  const expectedCli = expectedKilo.artifacts.find(artifact => artifact.role === 'cli');
  const expectedWrapper = expectedKilo.artifacts.find(artifact => artifact.role === 'control');
  const importedCli = importedKilo.artifacts.find(artifact => artifact.role === 'cli');
  const importedWrapper = importedKilo.artifacts.find(artifact => artifact.role === 'control');
  assert.ok(expectedCli && expectedWrapper && importedCli && importedWrapper);
  assert.equal(importedCli.sha256, expectedCli.sha256);
  assert.equal(importedWrapper.sha256, expectedWrapper.sha256);
  assert.equal(importedCli.transferBytes, expectedCli.transferBytes);
  assert.equal(importedWrapper.transferBytes, expectedWrapper.transferBytes);

  let storedDescriptorMatched = false;
  let storedArtifactsMatched = false;
  let cliBytes = 0;
  let wrapperBytes = 0;
  if (input.verifyStoredObjects !== false) {
    const { store, dispose } = await localR2ArtifactStore(packageRoot, {
      stateRoot: input.plan.runtimeStateRoot,
    });
    try {
      const descriptorBytes = await store.getBytes(
        runtimeArtifactReleaseKey(importedKilo.descriptorSha256)
      );
      assert.ok(descriptorBytes, 'imported descriptor object is missing from local R2 state');
      assert.equal(sha256Hex(descriptorBytes), importedKilo.descriptorSha256);
      storedDescriptorMatched = true;
      const descriptor = JSON.parse(new TextDecoder().decode(descriptorBytes)) as {
        artifacts?: Array<{ role?: string; sha256?: string; transferBytes?: number }>;
      };
      assert.ok(Array.isArray(descriptor.artifacts));
      for (const expected of [importedCli, importedWrapper]) {
        const descriptorArtifact = descriptor.artifacts.find(
          artifact => artifact.role === expected.role
        );
        assert.ok(descriptorArtifact, `descriptor missing ${expected.role} artifact`);
        assert.equal(descriptorArtifact.sha256, expected.sha256);
        assert.equal(descriptorArtifact.transferBytes, expected.transferBytes);
        const bytes = await store.getBytes(runtimeArtifactObjectKey(expected.sha256));
        assert.ok(bytes, `imported ${expected.role} object is missing from local R2 state`);
        assert.equal(bytes.byteLength, expected.transferBytes);
        assert.equal(sha256Hex(bytes), expected.sha256);
        if (expected.role === 'cli') cliBytes = bytes.byteLength;
        else wrapperBytes = bytes.byteLength;
      }
      storedArtifactsMatched = true;
    } finally {
      await dispose();
    }
  }

  return {
    sandboxRevision: metadata.manifest.sandboxRevision,
    startupMode: vars.RUNTIME_STARTUP_MODE,
    runtimeImage: vars.NATIVE_RUNTIME_IMAGE,
    descriptorSha256: vars.RUNTIME_RELEASE_DESCRIPTOR,
    cliVersion: importedKilo.cliVersion,
    observedCliVersion: importedKilo.observedCliVersion,
    wrapperVersion: importedKilo.wrapperVersion,
    cliDigest: importedCli.sha256,
    wrapperDigest: importedWrapper.sha256,
    storedDescriptorMatched,
    storedArtifactsMatched,
    objectBytes: { cli: cliBytes, wrapper: wrapperBytes },
  };
}

export function assertObservedSandboxMatchesManifest(
  status: SandboxStatus,
  expected: { kiloCliVersion: string; wrapperVersion: string }
): {
  status: string;
  provider: string | null;
  detailCode: string | null;
  sandboxType: string | null;
  kiloCliVersion: string | null;
  wrapperVersion: string | null;
} {
  assert.equal(status.status, 'active');
  assert.equal(status.detailCode, 'sandbox_ready');
  assert.equal(status.provider, 'Cloudflare Containers');
  assert.ok(status.runtime, 'sandbox status must report runtime metadata');
  assert.equal(status.runtime.kiloCliVersion, expected.kiloCliVersion);
  assert.equal(status.runtime.wrapperVersion, expected.wrapperVersion);
  return {
    status: status.status,
    provider: status.provider ?? null,
    detailCode: status.detailCode ?? null,
    sandboxType: status.runtime.sandboxType ?? null,
    kiloCliVersion: status.runtime.kiloCliVersion,
    wrapperVersion: status.runtime.wrapperVersion,
  };
}

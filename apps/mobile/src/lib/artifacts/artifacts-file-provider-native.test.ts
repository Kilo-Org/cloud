/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../test/swift-toolchain';

const corePath = new URL(
  '../../../targets/ArtifactsFileProvider/ArtifactMirrorCore.swift',
  import.meta.url
);
const extensionPath = new URL(
  '../../../targets/ArtifactsFileProvider/ArtifactsFileProviderExtension.swift',
  import.meta.url
);
const testsPath = new URL(
  '../../../modules/artifacts-provider/tests/ArtifactsFileProviderMirrorTests.swift',
  import.meta.url
);
const coreSource = readFileSync(corePath, 'utf8');
const extensionSource = readFileSync(extensionPath, 'utf8');

const toolchain = swiftToolchain();

function runSwiftChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'artifacts-file-provider-mirror-'));
  const binary = join(directory, 'mirror-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(corePath),
      fileURLToPath(testsPath),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain(
      'ArtifactsFileProviderMirror: all checks passed'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('artifacts File Provider mirror core', () => {
  it('keeps the mirror core Foundation-only and injects platform state from the extension', () => {
    expect(coreSource).toContain('import Foundation');
    for (const moduleName of ['Darwin', 'FileProvider', 'UniformTypeIdentifiers', 'UIKit']) {
      expect(coreSource).not.toContain(`import ${moduleName}`);
    }
    expect(coreSource).not.toContain('NSFileProviderItemIdentifier');
    expect(extensionSource).toContain('ArtifactMirror.production()');
    expect(extensionSource).toContain('ArtifactStaging(root: stagingRoot)');
    expect(extensionSource).toContain('sessionItems(sessionId: sessionId)');
    expect(extensionSource).toContain('mirror.fileItem(sessionId: sessionId, fileId: fileId)');
  });

  it('bounds the snapshot and filename caches with explicit invalidation hooks', () => {
    expect(coreSource).toContain('static let snapshotCacheTTL: TimeInterval =');
    expect(coreSource).toContain('static let maxCachedSessions = 64');
    expect(coreSource).toContain('static let filenameCacheTTL: TimeInterval = 5 * 60');
    expect(coreSource).toContain('func invalidateCache()');
    expect(coreSource).toContain('invalidationGeneration &+= 1');
    expect(coreSource).toContain('ticket < lastPublishedTicket');
  });

  it.runIf(toolchain !== undefined)(
    'executes native correctness, invalidation, work-count and staging checks',
    () => {
      if (toolchain === undefined) {
        return;
      }
      runSwiftChecks(toolchain);
    }
  );
});

/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const moduleSource = readFileSync(
  new URL('ios/KiloSystemSearchModule.swift', import.meta.url),
  'utf8'
);
const ledgerSource = readFileSync(
  new URL('ios/KiloSystemSearchLedger.swift', import.meta.url),
  'utf8'
);

const toolchain = swiftToolchain();

function runSwiftChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'system-search-ledger-'));
  const binary = join(directory, 'ledger-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/KiloSystemSearchLedger.swift', import.meta.url)),
      fileURLToPath(new URL('tests/KiloSystemSearchLedgerTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('iOS system search ledger contract', () => {
  it('keeps the existing ledger key and defaults wiring behind the shared owner', () => {
    expect(ledgerSource).toContain(
      'static let ledgerKey = "kilo-system-search-indexed-fingerprints"'
    );
    expect(ledgerSource).toContain('KiloSystemSearchUserDefaultsStorage');
    expect(ledgerSource).toContain('defaults.dictionary(forKey: key)');
    expect(moduleSource).toContain('KiloSystemSearchLedger.ledgerKey');
    expect(moduleSource).not.toContain('UserDefaults.standard');
  });

  it('applies additions before removals in one locked commit read-modify-write', () => {
    const commitStart = ledgerSource.indexOf('func commit(additions:');
    expect(commitStart).toBeGreaterThan(-1);
    const commitBody = ledgerSource.slice(commitStart, ledgerSource.indexOf('\n  }', commitStart));
    const additionsIndex = commitBody.indexOf('for (id, fingerprint) in additions');
    const removalsIndex = commitBody.indexOf('for id in removeIds');
    expect(additionsIndex).toBeGreaterThan(-1);
    expect(removalsIndex).toBeGreaterThan(additionsIndex);
  });

  it('routes indexed fingerprints, commits, and clears through the shared ledger', () => {
    const indexedStart = moduleSource.indexOf('AsyncFunction("indexedFingerprints")');
    expect(indexedStart).toBeGreaterThan(-1);
    const indexedBlock = moduleSource.slice(indexedStart, indexedStart + 200);
    expect(indexedBlock).toContain('KiloSystemSearchLedger.shared.snapshot()');

    const clearStart = moduleSource.indexOf('private func clear(promise: Promise)');
    expect(clearStart).toBeGreaterThan(-1);
    const clearBlock = moduleSource.slice(clearStart, clearStart + 900);
    expect(clearBlock).toContain('guard cleared else');
    expect(clearBlock).toContain('KiloSystemSearchLedger.shared.clear()');
    expect(clearBlock.indexOf('guard cleared else')).toBeLessThan(
      clearBlock.indexOf('KiloSystemSearchLedger.shared.clear()')
    );

    const commitStart = moduleSource.indexOf('private static func commitLedger');
    expect(commitStart).toBeGreaterThan(-1);
    const commitBlock = moduleSource.slice(commitStart);
    expect(commitBlock).toContain('KiloSystemSearchLedger.shared.commit(');
    expect(commitBlock).toContain('removeIds: removeIds');
  });

  it.runIf(toolchain !== undefined)(
    'executes the native ledger cache, capacity, expiry, and concurrency checks',
    () => {
      if (toolchain === undefined) {
        return;
      }
      runSwiftChecks(toolchain);
    }
  );
});

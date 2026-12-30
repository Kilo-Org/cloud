/* eslint-disable import/no-nodejs-modules -- the compile check shells out to the Swift toolchain, which only a Node test can do */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
  'utf8'
);
const DRAIN_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRevocationDrain.swift', import.meta.url),
  'utf8'
);
const MODULE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshModule.swift', import.meta.url),
  'utf8'
);
const PODSPEC_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefresh.podspec', import.meta.url),
  'utf8'
);
const PLUGIN_SOURCE = readFileSync(
  new URL('../../plugins/withHomeWidgetRefresh.js', import.meta.url),
  'utf8'
);

/** The body of the braced block `declaration` opens in `source`, braces balanced. */
function swiftBlock(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  expect(start, `${declaration} is not declared`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open, index + 1);
      }
    }
  }
  throw new Error(`${declaration} is never closed`);
}

const terminalBody = swiftBlock(STORE_SOURCE, 'static func terminal(');
const refreshBody = swiftBlock(STORE_SOURCE, 'static func refresh() async {');
const refreshSnapshotBody = swiftBlock(
  STORE_SOURCE,
  'private static func refreshSnapshot() async {'
);
const pushRegistrationBody = swiftBlock(
  STORE_SOURCE,
  'private static func makePushRegistrationCoordinator('
);
const runBody = swiftBlock(DRAIN_SOURCE, 'static func run(');
const claimBody = swiftBlock(DRAIN_SOURCE, 'static func claim(');
const reconcileBody = swiftBlock(DRAIN_SOURCE, 'static func reconcile(');

it('registers the shipped drain in both the app pod and widget target', () => {
  expect(PODSPEC_SOURCE).toContain("'HomeWidgetRevocationDrain.swift'");
  expect(PLUGIN_SOURCE).toMatch(
    /const MODULE_FILES = \[\s*'HomeWidgetRefreshStore\.swift',\s*'HomeWidgetRevocationDrain\.swift',/
  );
});

it('lets refusal publish signed-out state without starting or awaiting another drain', () => {
  expect(terminalBody).toContain('guard current(defaults, config, generation) else { return }');
  expect(terminalBody).toContain('HomeWidgetUtsPolicy.replacementPending(');
  expect(terminalBody).toContain('try? retireLocked(defaults, config)');
  expect(terminalBody).toContain('key: "homeWidgetUtsRefusal"');
  expect(terminalBody).toContain('defaults.set([["timestamp": Int(HomeWidgetUts.now),');
  expect(terminalBody).not.toContain('revokeRetired');
  expect(terminalBody).not.toMatch(/\bTask\b/);

  expect(refreshBody).toMatch(
    /\basync\s+let\s+revocations\s*:\s*Void\s*=\s*revokeRetired\s*\(\s*limit\s*:\s*2\s*\)/
  );
  expect(refreshBody).toContain('await refreshSnapshot()');
  expect(refreshBody).toContain('await revocations');
});

it('routes snapshot and push-token refusals through the non-draining terminal path', () => {
  expect(refreshSnapshotBody).toContain(
    'if http.statusCode == 401 || (HomeWidgetUts.grant(config) != nil && http.statusCode == 403)'
  );
  expect(refreshSnapshotBody).toContain('await terminal(config, generation)');
  expect(refreshSnapshotBody).not.toContain('revokeRetired');

  expect(pushRegistrationBody).toContain('[401, 403].contains(http.statusCode)');
  expect(pushRegistrationBody).toContain('await terminal(config, snapshot.generation)');
  expect(pushRegistrationBody).toContain('catch HomeWidgetUts.Failure.refused');
  expect(pushRegistrationBody).not.toContain('revokeRetired');
});

it('claims one bounded batch under a nonblocking advisory lock held through reconciliation', () => {
  const acquireIndex = runBody.indexOf('dependencies.acquireOwnership()');
  const claimIndex = runBody.indexOf('dependencies.claim(dependencies.now(), limit)');
  const groupStart = runBody.indexOf('withTaskGroup(');
  const revokeIndex = runBody.indexOf('dependencies.revoke(claimed.grant)');
  const reconcileIndex = runBody.indexOf('dependencies.reconcile(revoked)');
  expect(acquireIndex).toBeGreaterThanOrEqual(0);
  expect(claimIndex).toBeGreaterThan(acquireIndex);
  expect(groupStart).toBeGreaterThan(claimIndex);
  expect(revokeIndex).toBeGreaterThan(groupStart);
  expect(reconcileIndex).toBeGreaterThan(revokeIndex);
  expect(runBody).toContain('defer { dependencies.releaseOwnership() }');

  // Network work runs outside the shared state lock: only claim/reconcile
  // touch protected storage, and each does so in one state-lock critical section.
  expect(runBody).not.toMatch(/\blocked\b/);
  expect(runBody).not.toContain('writeProtected');
  expect(runBody).not.toContain('SecItemDelete');
  expect(DRAIN_SOURCE).toContain('flock(fd, LOCK_EX | LOCK_NB)');
  expect(DRAIN_SOURCE).toContain('O_CREAT | O_RDWR');
  expect(DRAIN_SOURCE).not.toMatch(/\bunlink\s*\(/);
  expect(DRAIN_SOURCE).not.toContain('removeItem');
  expect(DRAIN_SOURCE).toContain('deinit');
  expect(DRAIN_SOURCE).toContain('_ = close(descriptor)');
});

it('persists retry ordering and reconciles only the attempted refresh token', () => {
  expect(claimBody).toContain('grant["attemptCount"] as? Int ?? 0');
  expect(claimBody).toContain('grant["attemptedAt"] as? Double');
  expect(claimBody).toContain('entry["attemptCount"] = item.attempts + 1');
  expect(claimBody).toContain('entry["attemptedAt"] = now');
  expect(claimBody).toContain('grant["heldUntil"] as? Double, heldUntil > now');
  expect(claimBody).not.toMatch(/refreshToken|access_token|grantId|authorization/i);

  expect(reconcileBody).toContain('stored["refreshToken"] as? String == token');
  expect(reconcileBody).toContain('queue.removeValue(forKey: id)');

  const store = swiftBlock(STORE_SOURCE, 'static func revokeRetired(');
  expect(store).toContain('HomeWidgetAdvisoryLock(path: revocationLockURL?.path)');
  expect(store).toContain('HomeWidgetRevocationDrain.run(');
  expect(store).toContain('revoke: { grant in await HomeWidgetUts.revoke(grant) }');
  expect(MODULE_SOURCE).toContain('await HomeWidgetRefreshStore.revokeRetired()');
});

function runSwiftDrainChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'home-widget-revocation-drain-'));
  const binary = join(directory, 'drain-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/HomeWidgetRevocationDrain.swift', import.meta.url)),
      fileURLToPath(new URL('tests/HomeWidgetRevocationDrainTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain(
      'HomeWidgetRevocationDrain: all checks passed'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const toolchain = swiftToolchain();

if (toolchain !== undefined) {
  it('executes the native revocation drain checks', () => {
    runSwiftDrainChecks(toolchain);
  });
}

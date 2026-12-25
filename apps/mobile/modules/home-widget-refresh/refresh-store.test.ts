// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

// The native module is not built on this host, so this suite reads the source
// it ships to pin the widget refresh contract.
const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
  'utf8'
);
const MODULE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshModule.swift', import.meta.url),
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

const refreshBody = swiftBlock(STORE_SOURCE, 'static func refresh() async {');
const refreshSnapshotBody = swiftBlock(
  STORE_SOURCE,
  'private static func refreshSnapshot() async {'
);

it('awaits the bounded revocation batch before refresh returns on every path', () => {
  // No unstructured fire-and-forget task: WidgetKit may suspend the extension
  // as soon as refresh() returns, cutting an unawaited revocation short.
  expect(refreshBody).not.toMatch(/\bTask(?:\s*<[^>]*>)?(?:\s*\.\s*detached)?\s*[({]/);

  // The snapshot fetch and the bounded revocation batch run concurrently under
  // structured concurrency, and the batch is awaited before refresh() finishes.
  const startsRevocations = refreshBody.search(
    /\basync\s+let\s+revocations\s*:\s*Void\s*=\s*revokeRetired\s*\(\s*limit\s*:\s*2\s*\)/
  );
  const refreshSnapshot = refreshBody.indexOf('await refreshSnapshot()');
  const awaitsRevocations = refreshBody.search(/\bawait\s+revocations\b/);
  expect(startsRevocations).toBeGreaterThanOrEqual(0);
  expect(refreshSnapshot).toBeGreaterThan(startsRevocations);
  expect(awaitsRevocations).toBeGreaterThan(refreshSnapshot);

  // Every early exit belongs in refreshSnapshot so no return can skip the await.
  expect(refreshBody).not.toMatch(/\breturn\b/);
});

it('configure applies local widget state before returning and detaches push sync', () => {
  const configureBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("configure")');
  const configureDetached = swiftBlock(configureBody, 'Task.detached {');
  const configureSync = configureBody.replace(configureDetached, '');

  expect(configureSync).toContain(
    'let applied = try self.performOperation(epoch) { try HomeWidgetRefreshStore.configure(config) }'
  );
  expect(configureSync).not.toMatch(/\bawait\b/);
  expect(configureSync).toMatch(/\breturn\s+applied\b/);

  expect(configureDetached).not.toContain('self');
  const register = configureDetached.indexOf(
    'await HomeWidgetRefreshStore.registerStoredPushToken()'
  );
  const revoke = configureDetached.indexOf('await HomeWidgetRefreshStore.revokeRetired()');
  expect(register).toBeGreaterThanOrEqual(0);
  expect(revoke).toBeGreaterThan(register);
});

it('clear completes local teardown synchronously and detaches network work', () => {
  const clearBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("clear")');
  const clearDetached = swiftBlock(clearBody, 'Task.detached {');
  const clearSync = clearBody.replace(clearDetached, '');

  // No direct await before the detached task, so clear listeners run after
  // local state is already torn down.
  expect(clearSync).not.toMatch(/\bawait\b/);

  const admit = clearSync.indexOf('self.admitClear(epoch)');
  const reload = clearSync.indexOf('WidgetCenter.shared.reloadTimelines');
  const finish = clearSync.indexOf('self.finishClear(epoch)');
  const task = clearBody.indexOf('Task.detached {');
  expect(admit).toBeGreaterThanOrEqual(0);
  expect(reload).toBeGreaterThan(admit);
  expect(finish).toBeGreaterThan(reload);
  expect(task).toBeGreaterThan(finish);

  // Unregister must finish before grant revocation invalidates its access token.
  const unregister = clearDetached.indexOf('await HomeWidgetRefreshStore.unregisterPushToken');
  const revoke = clearDetached.indexOf('await HomeWidgetRefreshStore.revokeRetired()');
  expect(unregister).toBeGreaterThanOrEqual(0);
  expect(revoke).toBeGreaterThan(unregister);
});

it('keeps the snapshot early exits inside refreshSnapshot', () => {
  expect(refreshSnapshotBody).toContain('HomeWidgetUts.isRetiredStagingKey(key)');
  expect(refreshSnapshotBody).toContain(
    'guard let (config, generation) = captured else { return }'
  );
  expect(refreshSnapshotBody).toContain('try await widgetToken(config, generation)');
  expect(refreshSnapshotBody).toContain('try await session.data(for: request)');
});

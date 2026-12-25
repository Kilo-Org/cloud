// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

// The native module is not built on this host, so this suite reads the source
// it ships to pin the widget refresh contract.
const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
  'utf8'
);
const PROVIDER_SOURCE = readFileSync(
  new URL('ios/WidgetExtension/HomeWidgetTimelineProvider.swift', import.meta.url),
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

/** `body` with every balanced `Task.detached ... { ... }` block removed. */
function withoutDetachedTasks(body: string): string {
  let result = '';
  let cursor = 0;
  for (;;) {
    const start = body.indexOf('Task.detached', cursor);
    if (start === -1) {
      result += body.slice(cursor);
      return result;
    }
    const open = body.indexOf('{', start);
    expect(open).toBeGreaterThanOrEqual(0);
    let depth = 0;
    let end = open;
    for (; end < body.length; end += 1) {
      if (body[end] === '{') {
        depth += 1;
      } else if (body[end] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    expect(depth).toBe(0);
    result += body.slice(cursor, start);
    cursor = end + 1;
  }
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

it('keeps the snapshot early exits inside refreshSnapshot', () => {
  expect(refreshSnapshotBody).toContain('HomeWidgetUts.isRetiredStagingKey(key)');
  expect(refreshSnapshotBody).toContain(
    'guard let (config, generation) = captured else { return }'
  );
  expect(refreshSnapshotBody).toContain('try await widgetToken(config, generation)');
  expect(refreshSnapshotBody).toContain('try await session.data(for: request)');
});

it('evaluates the timeline policy from one lock and one keychain read', () => {
  const policyBody = swiftBlock(STORE_SOURCE, 'static func timelinePolicy(');
  const timelineBody = swiftBlock(PROVIDER_SOURCE, 'func getTimeline(');

  // One cross-process lock acquisition and at most one keychain context read per
  // timeline evaluation; pending revocations reuse that same locked snapshot.
  expect(policyBody.match(/\blocked\s*[({]/g) ?? []).toHaveLength(1);
  expect(policyBody.match(/\bcontext\s*\(\s*\)/g) ?? []).toHaveLength(1);
  expect(policyBody).toContain('hasPendingRevocationsLocked()');
  expect(policyBody).not.toContain('hasPendingRevocations()');

  // The timeline provider delegates entirely to timelinePolicy and never takes
  // its own lock or reads Keychain state directly.
  expect(timelineBody.match(/HomeWidgetRefreshStore\.timelinePolicy\(/g) ?? []).toHaveLength(1);
  expect(timelineBody).not.toContain('HomeWidgetRefreshStore.refreshable()');
  expect(timelineBody).not.toContain('HomeWidgetRefreshStore.hasPendingRevocations()');
  expect(timelineBody).not.toContain('HomeWidgetRefreshStore.locked');
  expect(timelineBody).not.toContain('HomeWidgetRefreshStore.context()');
});

it('removes the superseded timeline policy helpers', () => {
  expect(STORE_SOURCE).not.toContain('static func refreshable()');
  expect(STORE_SOURCE).not.toContain('static func hasPendingRevocations()');
  expect(STORE_SOURCE).not.toContain('enum RefreshCredential');
});

it('detaches push-token and revocation network work from configure and clear', () => {
  const configureBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("configure")');
  const clearBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("clear")');

  expect(withoutDetachedTasks(configureBody)).not.toMatch(/\bawait\b/);
  expect(withoutDetachedTasks(clearBody)).not.toMatch(/\bawait\b/);

  const configureTask = swiftBlock(configureBody, 'Task.detached(priority: .utility)');
  expect(configureTask).not.toContain('self');
  expect(configureTask).toContain('await previous?.value');
  expect(configureTask).toContain('await HomeWidgetRefreshStore.registerStoredPushToken()');
  expect(configureTask).toContain('await HomeWidgetRefreshStore.revokeRetired()');
  expect(configureTask.indexOf('previous?.value')).toBeLessThan(
    configureTask.indexOf('registerStoredPushToken')
  );
  expect(configureTask.indexOf('registerStoredPushToken')).toBeLessThan(
    configureTask.indexOf('revokeRetired')
  );

  const clearTask = swiftBlock(clearBody, 'Task.detached(priority: .utility)');
  expect(clearTask).not.toContain('self');
  expect(clearTask).toContain('await previous?.value');
  expect(clearTask).toContain('await HomeWidgetRefreshStore.unregisterPushToken(');
  expect(clearTask).toContain('await HomeWidgetRefreshStore.revokeRetired()');
  expect(clearTask.indexOf('previous?.value')).toBeLessThan(
    clearTask.indexOf('unregisterPushToken')
  );
  expect(clearTask.indexOf('unregisterPushToken')).toBeLessThan(clearTask.indexOf('revokeRetired'));
  expect(clearBody.indexOf('WidgetCenter.shared.reloadTimelines')).toBeLessThan(
    clearBody.indexOf('Task.detached')
  );
  expect(clearBody.indexOf('if captured.detached')).toBeLessThan(
    clearBody.indexOf('Task.detached')
  );

  expect(MODULE_SOURCE).toContain('private var backgroundTask: Task<Void, Never>?');
  expect(swiftBlock(MODULE_SOURCE, 'private func performOperation(')).toContain(
    'backgroundTask = schedule(backgroundTask)'
  );
  expect(clearBody).toContain('let previous = self.backgroundTask');
  expect(clearBody).toContain('self.backgroundTask = task');
});

it('completes local clear atomically inside admitClear and removes deferred clear state', () => {
  const admitClearBody = swiftBlock(MODULE_SOURCE, 'private func admitClear(');
  expect(admitClearBody).toContain('HomeWidgetRefreshStore.retireLocked(defaults, config)');
  expect(admitClearBody).toContain('HomeWidgetRefreshStore.clearLocked(defaults)');
  expect(admitClearBody).toContain('HomeWidgetRefreshStore.clear()');
  expect(admitClearBody.indexOf('homeWidgetPushToken')).toBeLessThan(
    admitClearBody.indexOf('HomeWidgetRefreshStore.clearLocked(defaults)')
  );
  expect(withoutDetachedTasks(admitClearBody)).not.toMatch(/\bawait\b/);
  expect(MODULE_SOURCE).not.toContain('pendingClearEpoch');
  expect(MODULE_SOURCE).not.toContain('finishClear');
});

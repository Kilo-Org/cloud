// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

// The native module is not built on this host, so this suite reads the source
// it ships to pin the widget refresh contract.
const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
  'utf8'
);
const UTS_SOURCE = readFileSync(new URL('ios/HomeWidgetUts.swift', import.meta.url), 'utf8');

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

it('keeps the snapshot early exits inside refreshSnapshot', () => {
  expect(refreshSnapshotBody).toContain('HomeWidgetUts.isRetiredStagingKey(key)');
  expect(refreshSnapshotBody).toContain(
    'guard let (config, generation) = captured else { return }'
  );
  expect(refreshSnapshotBody).toContain('try await widgetToken(config, generation)');
  expect(refreshSnapshotBody).toContain('try await session.data(for: request)');
});

it('persists validated DPoP nonces per issuer across cold widget launches', () => {
  const noncesBody = swiftBlock(UTS_SOURCE, 'private final class ServerNonces');
  expect(noncesBody).toContain('homeWidgetUtsDpopNonces');
  expect(noncesBody).toContain('defaults.data(forKey: defaultsKey)');
  expect(noncesBody).toContain('HomeWidgetUtsPolicy.cachedDpopNonce(');
  expect(noncesBody).toContain('HomeWidgetUtsPolicy.recordDpopNonce(');
  expect(noncesBody).toContain('defaults.set(bytes, forKey: Self.defaultsKey)');

  const sendBody = swiftBlock(UTS_SOURCE, 'private static func send(');
  expect(sendBody).toContain('serverNonces.set(');
  expect(sendBody).toContain('defaults: HomeWidgetRefreshStore.defaults');

  const renewBody = swiftBlock(UTS_SOURCE, 'static func renew(');
  expect(renewBody).toContain('serverNonces.nonce(');
  expect(renewBody).toContain('defaults: HomeWidgetRefreshStore.defaults');
  expect(renewBody).toContain('HomeWidgetUtsPolicy.nonceRetry(');
});

it('invalidates in-memory and persisted nonces when widget credentials are cleared', () => {
  const clearBody = swiftBlock(STORE_SOURCE, 'private static func clearWidgetDataLocked(');
  expect(clearBody).toContain('HomeWidgetUts.clearNonces(defaults)');
  expect(clearBody).not.toContain('locked(');

  const disableBody = swiftBlock(STORE_SOURCE, 'static func disableBackground()');
  expect(disableBody).toContain('HomeWidgetUts.clearNonces(defaults)');
  expect(disableBody).toContain('HomeWidgetUts.clearNonces(HomeWidgetRefreshStore.defaults)');
});

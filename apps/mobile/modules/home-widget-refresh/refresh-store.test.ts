// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

// The native module is not built on this host, so this suite reads the source
// it ships to pin the widget refresh contract.
const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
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
const revokeRetiredBody = swiftBlock(
  STORE_SOURCE,
  'static func revokeRetired(limit: Int = Int.max) async {'
);

it('bounds revocations in one task group and rewrites the keychain item once after the batch', () => {
  expect(revokeRetiredBody).toContain('[String: String]');
  expect(STORE_SOURCE).toMatch(/(?:private\s+)?static\s+let\s+maxConcurrentRevocations\s*=\s*4/);
  expect(revokeRetiredBody).toContain('withTaskGroup(of: String?.self)');
  expect(revokeRetiredBody).toContain('0..<maxConcurrentRevocations');
  expect(revokeRetiredBody).toContain('var candidates = batch.makeIterator()');

  // No per-item locked keychain rewrite inside the concurrent revocation work.
  const taskGroupStart = revokeRetiredBody.indexOf('withTaskGroup');
  const taskGroupEnd = revokeRetiredBody.indexOf('try? locked', taskGroupStart);
  expect(taskGroupStart).toBeGreaterThanOrEqual(0);
  expect(taskGroupEnd).toBeGreaterThan(taskGroupStart);
  const taskGroupBody = revokeRetiredBody.slice(taskGroupStart, taskGroupEnd);
  expect(taskGroupBody).not.toContain('locked');
  expect(taskGroupBody).not.toContain('writeProtected');
  expect(taskGroupBody).not.toContain('SecItemDelete');

  // The single post-batch read-modify-write runs only after the task group and
  // early-exits when nothing succeeded.
  expect(revokeRetiredBody).toContain('guard !succeeded.isEmpty else { return }');
  expect(revokeRetiredBody.indexOf('guard !succeeded.isEmpty')).toBeLessThan(taskGroupEnd);
  expect(revokeRetiredBody.slice(taskGroupEnd)).toContain('try protectedJSON(revocationQuery)');
  expect(revokeRetiredBody.slice(taskGroupEnd)).toContain(
    'writeProtected(revocationQuery, remaining)'
  );
  expect(revokeRetiredBody.match(/writeProtected\(revocationQuery/g)).toHaveLength(1);
  expect(revokeRetiredBody.match(/SecItemDelete\(revocationQuery/g)).toHaveLength(1);
});

it('skips revocation work when the limit is zero or negative', () => {
  expect(revokeRetiredBody).toContain('guard limit > 0 else { return }');
});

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

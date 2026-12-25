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
const PROVIDER_SOURCE = readFileSync(
  new URL('ios/WidgetExtension/HomeWidgetTimelineProvider.swift', import.meta.url),
  'utf8'
);
const MODULE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshModule.swift', import.meta.url),
  'utf8'
);
const ANDROID_STORE_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
    import.meta.url
  ),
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

it('hydrates and persists bounded DPoP nonces under the App Group lock', () => {
  const noncesBody = swiftBlock(UTS_SOURCE, 'private final class ServerNonces:');

  // Cold widget launches read and write the per-issuer nonce map through the
  // bounded policy helpers instead of keeping an in-memory-only dictionary.
  expect(noncesBody).toContain('HomeWidgetRefreshStore.dpopNoncesKey');
  expect(noncesBody).toContain('HomeWidgetUtsPolicy.cachedDpopNonce');
  expect(noncesBody).toContain('HomeWidgetUtsPolicy.updatedDpopNonces');
  expect(noncesBody.match(/HomeWidgetRefreshStore\.locked/g) ?? []).toHaveLength(2);
  expect(noncesBody).toContain('defaults.set(data, forKey: HomeWidgetRefreshStore.dpopNoncesKey)');

  // Only nonce values and timestamps enter UserDefaults; credentials do not.
  expect(noncesBody).not.toMatch(/refreshToken|access_token|grantId|authorization/i);

  // A stale persisted nonce still takes the single `use_dpop_nonce` retry and
  // an unreplaced refusal clears the stored value.
  expect(UTS_SOURCE).toContain('HomeWidgetUtsPolicy.nonceRetry');
  expect(UTS_SOURCE).toContain('serverNonces[target.issuer] = nil');
});

it('detaches push-token registration and revocation from configure', () => {
  const configureBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("configure")');
  const taskBody = swiftBlock(configureBody, 'Task.detached');

  // The local configuration completes first; best-effort HTTP calls run in a
  // detached task that does not capture the module instance.
  expect(configureBody.indexOf('performOperation(epoch)')).toBeLessThan(
    configureBody.indexOf('Task.detached')
  );
  expect(taskBody).not.toMatch(/\bself\b/);
  expect(taskBody).toContain('await HomeWidgetRefreshStore.registerStoredPushToken()');
  const registerIndex = taskBody.indexOf('await HomeWidgetRefreshStore.registerStoredPushToken()');
  const revokeIndex = taskBody.indexOf('await HomeWidgetRefreshStore.revokeRetired()');
  expect(revokeIndex).toBeGreaterThan(registerIndex);

  const outsideTask = configureBody.replace(taskBody, '');
  expect(outsideTask).not.toMatch(
    /\bawait\s+HomeWidgetRefreshStore\.(?:registerStoredPushToken|unregisterPushToken|revokeRetired)\b/
  );
});

it('finishes local clear synchronously and detaches unregister before revocation', () => {
  const clearBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("clear")');
  const taskBody = swiftBlock(clearBody, 'Task.detached');

  // Local state is cleared before the promise resolves; only the best-effort
  // HTTP calls are detached and they never capture the module instance.
  const outsideTask = clearBody.replace(taskBody, '');
  expect(outsideTask).not.toMatch(/\bawait\b/);
  expect(outsideTask).toContain('self.finishClear(epoch)');
  expect(outsideTask.indexOf('self.finishClear(epoch)')).toBeLessThan(
    clearBody.indexOf('Task.detached')
  );
  expect(taskBody).not.toMatch(/\bself\b/);
  expect(clearBody).toContain('Task.detached { [captured] in');

  // The captured access token is used before revoking the retired grant, and the
  // cleared grant's revocation hold is released only once unregister finishes.
  const unregisterIndex = taskBody.indexOf('await HomeWidgetRefreshStore.unregisterPushToken(');
  const releaseIndex = taskBody.indexOf('HomeWidgetRefreshStore.releaseRevocationHold(');
  const revokeIndex = taskBody.indexOf('await HomeWidgetRefreshStore.revokeRetired()');
  expect(unregisterIndex).toBeGreaterThanOrEqual(0);
  expect(releaseIndex).toBeGreaterThan(unregisterIndex);
  expect(revokeIndex).toBeGreaterThan(releaseIndex);
});

it('holds a cleared grant revocation until its push-token unregister finishes', () => {
  const admitBody = swiftBlock(MODULE_SOURCE, 'private func admitClear(');
  const queueBody = swiftBlock(STORE_SOURCE, 'private static func queueRevocationLocked(');
  const releaseBody = swiftBlock(STORE_SOURCE, 'static func releaseRevocationHold(');
  const revokeBody = swiftBlock(STORE_SOURCE, 'static func revokeRetired(');
  const retireBody = swiftBlock(STORE_SOURCE, 'static func retireLocked(');

  // Clear admits the retirement with a hold so a detached configure revocation
  // cannot revoke the grant while clear is still unregistering its push token.
  expect(admitBody).toContain('retireLocked(defaults, config, holdUnregister: true)');
  expect(retireBody).toContain(
    'queueRevocationLocked(HomeWidgetUts.grant(config), holdUnregister: holdUnregister)'
  );

  // The hold is persisted in the shared revocation queue with a bounded TTL and
  // skipped by any drain (app configure or widget refresh) while still active.
  expect(STORE_SOURCE).toMatch(/static let unregisterHoldTTL: Double = [0-9_]+/);
  expect(queueBody).toContain('entry["heldUntil"] = HomeWidgetUts.now + unregisterHoldTTL');
  const holdIndex = revokeBody.indexOf('heldUntil');
  const revokeIndex = revokeBody.indexOf('HomeWidgetUts.revoke(grant)');
  expect(holdIndex).toBeGreaterThanOrEqual(0);
  expect(revokeIndex).toBeGreaterThan(holdIndex);
  expect(revokeBody).toContain('continue');

  // Unregister completion explicitly invalidates the hold before revoking.
  expect(releaseBody).toContain('removeValue(forKey: "heldUntil")');
  expect(releaseBody).toContain('writeProtected(revocationQuery, queue)');
});

it('batches Android widget revocations behind a bounded pool with one commit', () => {
  const revokeBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun revokeRetired(');
  const invokeAll = revokeBody.indexOf('invokeAll(');

  // Concurrent revocations use a fixed pool bounded by the concurrency constant,
  // and the pool is always torn down.
  expect(revokeBody).toMatch(
    /Executors\.newFixedThreadPool\(\s*minOf\(\s*grants\.size\s*,\s*REVOCATION_CONCURRENCY\s*\)\s*\)/
  );
  expect(ANDROID_STORE_SOURCE).toMatch(/private const val REVOCATION_CONCURRENCY = 4\b/);
  expect(invokeAll).toBeGreaterThanOrEqual(0);
  expect(revokeBody).toContain('shutdown()');

  // The queue is re-encrypted and committed once, only after all requests finish.
  expect(revokeBody.match(/\bprotect\(/g) ?? []).toHaveLength(1);
  expect(revokeBody.indexOf('protect(')).toBeGreaterThan(invokeAll);
  expect(revokeBody.match(/\.commit\(\)/g) ?? []).toHaveLength(1);
  expect(revokeBody.indexOf('.commit()')).toBeGreaterThan(invokeAll);
});

it('invalidates persisted DPoP nonces on clear, retirement and background disable', () => {
  const clearWidgetData = swiftBlock(STORE_SOURCE, 'private static func clearWidgetDataLocked(');
  const disableBackground = swiftBlock(STORE_SOURCE, 'static func disableBackground()');
  const prepare = swiftBlock(STORE_SOURCE, 'static func prepareUtsGrant(');
  const retire = swiftBlock(STORE_SOURCE, 'static func retireLocked(');

  expect(STORE_SOURCE).toContain('static let dpopNoncesKey = "homeWidgetUtsDpopNonces"');
  expect(clearWidgetData).toContain('HomeWidgetUts.clearServerNoncesLocked(defaults)');
  expect(disableBackground).toContain('HomeWidgetUts.clearServerNoncesLocked(defaults)');
  expect(prepare).toContain('clearLocked(defaults)');
  expect(retire).toContain('clearWidgetDataLocked(defaults)');
  expect(UTS_SOURCE).toContain('static func clearServerNoncesLocked(_ defaults: UserDefaults)');
});

it('revokes queued grants concurrently and rewrites the queue once per batch', () => {
  const revokeBody = swiftBlock(STORE_SOURCE, 'static func revokeRetired(');
  const groupBody = swiftBlock(revokeBody, 'withTaskGroup(');

  // The batch runs under structured concurrency with a fixed concurrency bound.
  expect(revokeBody).toContain('withTaskGroup');
  expect(revokeBody).toContain('revocationConcurrency');
  expect(STORE_SOURCE).toMatch(/static let revocationConcurrency = [0-9]+/);

  // No cross-process lock, keychain rewrite or deletion happens per revoked item
  // inside the task group.
  expect(groupBody).not.toMatch(/\blocked\b/);
  expect(groupBody).not.toContain('writeProtected');
  expect(groupBody).not.toContain('SecItemDelete');

  // The queue is re-read under the lock and written once after the group ends.
  const groupEnd = revokeBody.indexOf(groupBody) + groupBody.length;
  const writeIndex = revokeBody.indexOf('writeProtected(revocationQuery');
  expect(writeIndex).toBeGreaterThan(groupEnd);
  expect(revokeBody.match(/writeProtected\(revocationQuery/g) ?? []).toHaveLength(1);
});

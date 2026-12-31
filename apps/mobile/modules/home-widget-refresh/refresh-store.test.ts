/* eslint-disable max-lines -- one contract suite pins the native widget refresh store, timeline policy, revocation and storage boundaries together */
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only contract check, runs in node, never bundled into the app
import { createRequire } from 'node:module';

import { expect, it } from 'vitest';

// The native module is not built on this host, so this suite reads the source
// it ships to pin the widget refresh contract.
const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
  'utf8'
);
const DRAIN_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRevocationDrain.swift', import.meta.url),
  'utf8'
);
const CONTRACT_SOURCE = readFileSync(
  new URL('ios/HomeWidgetContract.swift', import.meta.url),
  'utf8'
);
const CONTRACT = JSON.parse(
  readFileSync(new URL('../../plugins/home-widget-contract.json', import.meta.url), 'utf8')
) as {
  widgetName: string;
  refreshTaskKey: string;
  keychainAccessGroupInfoPlistKey: string;
  press: {
    keys: { action: string; approval: string; at: string };
    actions: { approve: string; newAgent: string };
    ttlMs: number;
  };
};
const require = createRequire(import.meta.url);
const { generateHomeWidgetContractSwift } = require('../../plugins/withHomeWidgetRefresh.js') as {
  generateHomeWidgetContractSwift: () => string;
};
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
const ANDROID_WORKER_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetRefreshWorker.kt',
    import.meta.url
  ),
  'utf8'
);
const ANDROID_JSON_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetJson.kt',
    import.meta.url
  ),
  'utf8'
);
const ANDROID_MODULE_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetRefreshModule.kt',
    import.meta.url
  ),
  'utf8'
);
const ANDROID_BUILD_GRADLE_SOURCE = readFileSync(
  new URL('android/build.gradle', import.meta.url),
  'utf8'
);
const APP_ENTRY_SOURCE = readFileSync(new URL('../../index.js', import.meta.url), 'utf8');
const WIDGET_ACTIONS_SOURCE = readFileSync(
  new URL('../../src/glanceable-ios/widget-actions.ts', import.meta.url),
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

function uiThreadBlocks(source: string): string[] {
  const blocks: string[] = [];
  let remaining = source;
  let index = remaining.indexOf('UiThreadUtil.runOnUiThread');
  while (index >= 0) {
    const open = remaining.indexOf('{', index);
    const block = swiftBlock(remaining.slice(index), 'UiThreadUtil.runOnUiThread');
    blocks.push(block);
    remaining = remaining.slice(0, index) + remaining.slice(open + block.length);
    index = remaining.indexOf('UiThreadUtil.runOnUiThread');
  }
  return blocks;
}

function withoutUiThreadBlocks(source: string): string {
  let remaining = source;
  let index = remaining.indexOf('UiThreadUtil.runOnUiThread');
  while (index >= 0) {
    const open = remaining.indexOf('{', index);
    const block = swiftBlock(remaining.slice(index), 'UiThreadUtil.runOnUiThread');
    remaining = remaining.slice(0, index) + remaining.slice(open + block.length);
    index = remaining.indexOf('UiThreadUtil.runOnUiThread');
  }
  return remaining;
}

const refreshBody = swiftBlock(STORE_SOURCE, 'static func refresh() async {');
const refreshSnapshotBody = swiftBlock(
  STORE_SOURCE,
  'private static func refreshSnapshot() async {'
);

it('pins the shared widget press-marker wire contract', () => {
  expect(CONTRACT).toEqual({
    widgetName: 'ActiveAgentsWidget',
    refreshTaskKey: 'HomeWidgetRefresh',
    keychainAccessGroupInfoPlistKey: 'HomeWidgetKeychainAccessGroup',
    press: {
      keys: {
        action: 'pendingAction',
        approval: 'pendingApprovalKey',
        at: 'pendingActionAt',
      },
      actions: { approve: 'approve', newAgent: 'new-agent' },
      ttlMs: 300_000,
    },
  });
});

it('keeps the checked-in Swift contract in sync with the shared JSON contract', () => {
  expect(CONTRACT_SOURCE).toBe(generateHomeWidgetContractSwift());
  expect(STORE_SOURCE).toContain('HomeWidgetContract.widgetName');
  expect(STORE_SOURCE).not.toContain('"ActiveAgentsWidget"');
  expect(STORE_SOURCE).toContain('HomeWidgetContract.pendingActionKey');
  expect(STORE_SOURCE).toContain('HomeWidgetContract.pendingApprovalKey');
  expect(STORE_SOURCE).toContain('HomeWidgetContract.pendingActionAtKey');
  expect(STORE_SOURCE).toContain('HomeWidgetContract.approveAction');
  expect(STORE_SOURCE).toContain('HomeWidgetContract.newAgentAction');
  expect(STORE_SOURCE).toContain('HomeWidgetContract.pendingActionTTL');
});

it('rebuilds native timelines from the shared redraw timeline and sends the device timezone', () => {
  const requestBody = swiftBlock(STORE_SOURCE, 'static func request(');
  expect(requestBody).toContain('X-Timezone');
  expect(requestBody).toContain('TimeZone.current.identifier');
  expect(refreshSnapshotBody).toContain('payload["redrawTimeline"] as? [[String: Any]]');
  expect(refreshSnapshotBody).toContain('payload["presentationTimeline"] as? [[String: Any]]');
  expect(refreshSnapshotBody).toContain('HomeWidgetTimelinePolicy.addingExpiryFrame(');
  expect(refreshSnapshotBody).toContain('HomeWidgetTimelinePolicy.isExpired(');

  const androidFetchBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun fetch(context: Context)');
  expect(androidFetchBody).toContain(
    'connection.setRequestProperty("X-Timezone", java.util.TimeZone.getDefault().id)'
  );
});

it('derives refresh identifiers from the shared widget contract', () => {
  expect(STORE_SOURCE).toContain('HomeWidgetContract.keychainAccessGroupInfoPlistKey');
  expect(STORE_SOURCE).not.toContain('"HomeWidgetKeychainAccessGroup"');
  expect(PLUGIN_SOURCE).toContain('HOME_WIDGET_CONTRACT.keychainAccessGroupInfoPlistKey');
  expect(PLUGIN_SOURCE).not.toContain('HomeWidgetKeychainAccessGroup');

  expect(ANDROID_BUILD_GRADLE_SOURCE).toContain('plugins/home-widget-contract.json');
  expect(ANDROID_BUILD_GRADLE_SOURCE).toContain('refreshTaskKey');
  expect(ANDROID_BUILD_GRADLE_SOURCE).toContain('HOME_WIDGET_REFRESH_TASK_KEY');
  expect(ANDROID_WORKER_SOURCE).toContain('BuildConfig.HOME_WIDGET_REFRESH_TASK_KEY');
  expect(ANDROID_WORKER_SOURCE).not.toContain('"HomeWidgetRefresh"');
  expect(APP_ENTRY_SOURCE).toContain('HOME_WIDGET_CONTRACT.refreshTaskKey');
  expect(APP_ENTRY_SOURCE).not.toContain("'HomeWidgetRefresh'");
});

it('dispatches the new-agent press through the shared action constant', () => {
  expect(WIDGET_ACTIONS_SOURCE).toContain('PRESS_ACTIONS.newAgent');
  expect(WIDGET_ACTIONS_SOURCE).not.toContain("action === 'new-agent'");
});

it('speaks stale status in the native label without changing the visual status line', () => {
  expect(refreshSnapshotBody).toContain(
    '!expired, status == "content", presentation["stale"] as? Bool == true'
  );
  expect(refreshSnapshotBody).toContain('if let stale = copy["stale"]');
  expect(refreshSnapshotBody).toContain('labelInput["statusLine"] = props["statusLine"]');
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

  // Refusal publishes the signed-out timeline without starting or awaiting a drain.
  const terminalBody = swiftBlock(
    STORE_SOURCE,
    'static func terminal(_ config: [String: Any], _ generation: String) async {'
  );
  expect(terminalBody).not.toContain('revokeRetired');
  expect(terminalBody).not.toMatch(/\bawait\b/);
  expect(terminalBody).toContain('try? retireLocked(defaults, config)');
  expect(terminalBody.indexOf('try? retireLocked(defaults, config)')).toBeLessThan(
    terminalBody.indexOf('defaults.set([["timestamp"')
  );
  expect(terminalBody).toContain('defaults.synchronize()');
});

it('keeps the snapshot early exits inside refreshSnapshot', () => {
  expect(refreshSnapshotBody).toContain('HomeWidgetUts.isRetiredStagingKey(key)');
  expect(refreshSnapshotBody).toContain(
    'guard let (config, generation) = captured else { return }'
  );
  expect(refreshSnapshotBody).toContain('try await widgetToken(config, generation)');
  expect(refreshSnapshotBody).toContain('try await session.data(for: request)');
});

it('skips fresh cached snapshots until refreshAt or a new generation', () => {
  const retiredIndex = refreshSnapshotBody.indexOf('HomeWidgetUts.isRetiredStagingKey(key)');
  const snapshotIndex = refreshSnapshotBody.indexOf(
    'readJSON(defaults, "homeWidgetData")?["snapshot"] is [String: Any]'
  );
  expect(retiredIndex).toBeGreaterThanOrEqual(0);
  expect(snapshotIndex).toBeGreaterThan(retiredIndex);

  const guardBody = refreshSnapshotBody.slice(
    snapshotIndex,
    refreshSnapshotBody.indexOf('return (config, generation)')
  );
  expect(guardBody).toContain('defaults.double(forKey: "homeWidgetRefreshAt") > HomeWidgetUts.now');
  expect(guardBody).toContain('defaults.string(forKey: timelineGenerationKey) == generation');
  expect(guardBody).toContain('defaults.array(forKey: timelineKey) as? [[String: Any]] != nil');
  expect(guardBody).toContain('return nil');

  const timelineWrite = refreshSnapshotBody.indexOf('defaults.set(entries, forKey: timelineKey)');
  const generationWrite = refreshSnapshotBody.indexOf(
    'defaults.set(generation, forKey: timelineGenerationKey)'
  );
  expect(timelineWrite).toBeGreaterThanOrEqual(0);
  expect(generationWrite).toBeGreaterThan(timelineWrite);

  const clearBody = swiftBlock(STORE_SOURCE, 'private static func clearWidgetDataLocked(');
  expect(clearBody).toContain('timelineGenerationKey');
  const disableBody = swiftBlock(STORE_SOURCE, 'static func disableBackground()');
  expect(disableBody).toContain('defaults.removeObject(forKey: timelineGenerationKey)');

  // configure rotates the generation and leaves the timeline generation stale so
  // the app-published snapshot is fetched and rebuilt into the widget timeline.
  const configureBody = swiftBlock(STORE_SOURCE, 'static func configure(');
  expect(configureBody).toContain(
    'defaults.set(UUID().uuidString, forKey: "homeWidgetGeneration")'
  );
  expect(configureBody).not.toContain('timelineGenerationKey');

  const generationKeyBody = swiftBlock(STORE_SOURCE, 'static var timelineGenerationKey: String {');
  expect(generationKeyBody).toContain('homeWidgetTimelineGeneration');
});

it('reuses captured refresh state without duplicate lock or keychain reads', () => {
  const tokenBody = swiftBlock(STORE_SOURCE, 'static func widgetToken(');

  // refreshSnapshot takes only its initial capture lock and its final write lock,
  // reading Keychain context once itself; the stale pre-request lock is gone.
  expect(refreshSnapshotBody.match(/\blocked\b/g) ?? []).toHaveLength(2);
  expect(refreshSnapshotBody.match(/\bcontext\s*\(\s*\)/g) ?? []).toHaveLength(1);
  expect(refreshSnapshotBody).not.toMatch(/\blocked\s*\(\s*\{\s*current\s*\(/);

  // The final timeline write still validates fixture mode, generation, scope and
  // account epoch under the same lock that persists the snapshot.
  const finalWrite = refreshSnapshotBody.lastIndexOf('locked {');
  const lastCapture = refreshSnapshotBody.indexOf('let captured = locked');
  expect(finalWrite).toBeGreaterThan(lastCapture);
  expect(refreshSnapshotBody.slice(finalWrite)).toContain(
    'guard current(defaults, config, generation) else { return }'
  );

  // widgetToken validates a renewed grant and writes it from one locked context
  // snapshot instead of reading Keychain context twice.
  expect(tokenBody.match(/\blocked\b/g) ?? []).toHaveLength(1);
  expect(tokenBody.match(/\bcontext\s*\(\s*\)/g) ?? []).toHaveLength(1);
  expect(tokenBody).toContain('guard !defaults.bool(forKey: "homeWidgetFixture")');
  expect(tokenBody).toContain('defaults.string(forKey: "homeWidgetGeneration") == generation');
  expect(tokenBody).toContain('latest["scopeKey"] as? String == config["scopeKey"] as? String');
  expect(tokenBody).toContain('latest["accountEpoch"] as? Int == config["accountEpoch"] as? Int');
  const validateIndex = tokenBody.indexOf('var latest = context()');
  const updateIndex = tokenBody.indexOf('latest["uts"] = renewed');
  expect(validateIndex).toBeGreaterThanOrEqual(0);
  expect(updateIndex).toBeGreaterThan(validateIndex);

  // Structural work across both refresh helpers: two locks/reads on the fresh
  // path and three on the renewal path, rather than the prior duplicate checks.
  const refreshLocks =
    (refreshSnapshotBody.match(/\blocked\b/g) ?? []).length +
    (tokenBody.match(/\blocked\b/g) ?? []).length;
  const refreshContextReads =
    (refreshSnapshotBody.match(/\bcontext\s*\(\s*\)/g) ?? []).length +
    (tokenBody.match(/\bcontext\s*\(\s*\)/g) ?? []).length;
  const refreshCurrentChecks = refreshSnapshotBody.match(/\bcurrent\s*\(/g) ?? [];
  expect(refreshLocks).toBe(3);
  expect(refreshContextReads).toBe(2);
  expect(refreshCurrentChecks).toHaveLength(1);
});

it('evaluates the timeline policy from one lock and one keychain read', () => {
  const policyBody = swiftBlock(STORE_SOURCE, 'static func timelinePolicy(');
  const timelineBody = swiftBlock(PROVIDER_SOURCE, 'func getTimeline(');

  // One cross-process lock acquisition and at most one keychain context read per
  // timeline evaluation.
  expect(policyBody.match(/\blocked\s*[({]/g) ?? []).toHaveLength(1);
  expect(policyBody.match(/\bcontext\s*\(\s*\)/g) ?? []).toHaveLength(1);

  // Queued revocations are drained by app flows, never by timeline wakes: a
  // widget-initiated terminal leaves no context, so waking for the queue would
  // reschedule every 15 minutes indefinitely without draining anything.
  expect(policyBody).not.toContain('hasPendingRevocationsLocked');
  expect(policyBody).not.toContain('hasPendingRevocations()');
  expect(policyBody).not.toMatch(/addingTimeInterval\(900\)/);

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
  expect(STORE_SOURCE).not.toContain('static func hasPendingRevocationsLocked()');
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

it('retires the widget key before detaching its revocation drain', () => {
  const deleteBody = swiftBlock(MODULE_SOURCE, 'AsyncFunction("deleteUtsWidgetKey")');
  const taskBody = swiftBlock(deleteBody, 'Task.detached');

  // Local key retirement stays durable and synchronous; the best-effort grant
  // revocation drain runs detached and never captures the module instance.
  const retireIndex = deleteBody.indexOf('try HomeWidgetRefreshStore.retireUtsKey(id)');
  expect(retireIndex).toBeGreaterThanOrEqual(0);
  expect(retireIndex).toBeLessThan(deleteBody.indexOf('Task.detached'));
  expect(taskBody).not.toMatch(/\bself\b/);
  const outsideTask = deleteBody.replace(taskBody, '');
  expect(outsideTask).not.toMatch(/\bawait\b/);
  expect(taskBody).toContain('await HomeWidgetRefreshStore.revokeRetired()');
});

it('holds a cleared grant revocation until its push-token unregister finishes', () => {
  const admitBody = swiftBlock(MODULE_SOURCE, 'private func admitClear(');
  const queueBody = swiftBlock(STORE_SOURCE, 'private static func queueRevocationLocked(');
  const releaseBody = swiftBlock(STORE_SOURCE, 'static func releaseRevocationHold(');
  const claimBody = swiftBlock(DRAIN_SOURCE, 'static func claim(');
  const retireBody = swiftBlock(STORE_SOURCE, 'static func retireLocked(');

  // Clear admits the retirement with a hold so a detached configure revocation
  // cannot revoke the grant while clear is still unregistering its push token.
  expect(admitBody).toContain('retireLocked(defaults, config, holdUnregister: true)');
  expect(retireBody).toContain(
    'queueRevocationLocked(HomeWidgetUts.grant(config), holdUnregister: holdUnregister)'
  );

  // The hold is persisted in the shared revocation queue with a bounded TTL and
  // skipped by any drain while still active.
  expect(STORE_SOURCE).toMatch(/static let unregisterHoldTTL: Double = [0-9_]+/);
  expect(queueBody).toContain('entry["heldUntil"] = HomeWidgetUts.now + unregisterHoldTTL');
  const holdIndex = claimBody.indexOf(
    'grant["heldUntil"] as? Double, heldUntil > now { return nil }'
  );
  const mutateIndex = claimBody.indexOf('queue[item.id] = entry');
  expect(holdIndex).toBeGreaterThanOrEqual(0);
  expect(mutateIndex).toBeGreaterThan(holdIndex);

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
  const runBody = swiftBlock(DRAIN_SOURCE, 'static func run(');
  const groupBody = swiftBlock(runBody, 'withTaskGroup(');
  const claimStoreBody = swiftBlock(STORE_SOURCE, 'private static func claimRevocations(');
  const reconcileStoreBody = swiftBlock(STORE_SOURCE, 'private static func reconcileRevocations(');

  // The batch runs under structured concurrency with a fixed concurrency bound.
  expect(runBody).toContain('withTaskGroup');
  expect(runBody).toContain('dependencies.concurrency');
  expect(STORE_SOURCE).toMatch(/static let revocationConcurrency = [0-9]+/);
  expect(STORE_SOURCE).toContain('concurrency: revocationConcurrency');

  // No cross-process lock, keychain rewrite or deletion happens per revoked item
  // inside the task group.
  expect(groupBody).not.toMatch(/\blocked\b/);
  expect(groupBody).not.toContain('writeProtected');
  expect(groupBody).not.toContain('SecItemDelete');

  // Claim and reconciliation each take the state lock around one protected read
  // and write; the network group runs between them outside that lock.
  const groupEnd = runBody.indexOf(groupBody) + groupBody.length;
  const reconcileIndex = runBody.indexOf('dependencies.reconcile(revoked)');
  expect(reconcileIndex).toBeGreaterThan(groupEnd);
  expect(claimStoreBody).toContain('HomeWidgetRevocationDrain.claim(&queue');
  expect(claimStoreBody).toContain(
    'try protectedJSON(revocationQuery) as? HomeWidgetRevocationDrain.Queue'
  );
  expect(claimStoreBody.match(/writeProtected\(revocationQuery/g) ?? []).toHaveLength(1);
  expect(reconcileStoreBody).toContain('HomeWidgetRevocationDrain.reconcile(&remaining');
  expect(reconcileStoreBody).toContain(
    'try protectedJSON(revocationQuery) as? HomeWidgetRevocationDrain.Queue'
  );
  expect(reconcileStoreBody.match(/writeProtected\(revocationQuery/g) ?? []).toHaveLength(1);
});

it('keeps Android mutable widget state only in dedicated preferences', () => {
  const mutableKeys =
    /private val MUTABLE_CONFIG_KEYS = setOf\(([^)]*)\)/.exec(ANDROID_STORE_SOURCE)?.[1] ?? '';
  expect(mutableKeys).not.toBe('');
  expect(
    [...mutableKeys.matchAll(/"([^"]+)"/g)]
      .map(match => match[1] ?? '')
      .sort((a, b) => a.localeCompare(b))
  ).toEqual([
    'data',
    'home',
    'presentationTimeline',
    'redrawTimeline',
    'refreshAt',
    'refreshDelay',
  ]);

  const readBody = swiftBlock(ANDROID_STORE_SOURCE, 'private fun readProtected(');
  expect(readBody).toContain(
    'val value = if (name == "protectedContext") sanitizedConfig(parsed) else parsed'
  );
  expect(readBody).toContain('store.edit().putString(name, protect(value)).commit()');

  const sanitizeBody = swiftBlock(ANDROID_STORE_SOURCE, 'private fun sanitizedConfig(');
  expect(sanitizeBody).toMatch(
    /if \(key !in MUTABLE_CONFIG_KEYS\) sanitized\.put\(key, config\.get\(key\)\)/
  );
  expect(ANDROID_STORE_SOURCE).toContain(
    'private fun protectConfig(config: JSONObject): String = protect(sanitizedConfig(config))'
  );

  const configureBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun configure(');
  // The snapshot and timing stay in the dedicated preferences that background
  // refresh writes, while the protected config never carries a stale copy.
  expect(configureBody).toContain('putString("protectedContext", protectConfig(config))');
  expect(configureBody).not.toMatch(/\bprotect\s*\(/);
  expect(configureBody).toContain('putString("data", config.getJSONObject("data").toString())');
  expect(configureBody).toContain('putLong("refreshAt", refreshAt)');
  expect(configureBody).toContain(
    'putLong("refreshDelay", delayFrom(refreshAt, System.currentTimeMillis()))'
  );

  const tokenBody = swiftBlock(ANDROID_STORE_SOURCE, 'private fun widgetToken(');
  expect(tokenBody).toContain(
    'putString("protectedContext", protectConfig(latest.put("uts", renewed)))'
  );
  expect(tokenBody).not.toMatch(/\bprotect\s*\(/);
});

it('bounds Android widget config, fence and presence caches with monotonic TTLs', () => {
  expect(ANDROID_STORE_SOURCE).toMatch(/private const val CONFIG_CACHE_TTL_MS = 30_000L\b/);
  expect(ANDROID_STORE_SOURCE).toMatch(/private const val WIDGET_PRESENCE_CACHE_TTL_MS = 5_000L\b/);
  // Each cache holds at most one entry, never a growing map.
  expect(ANDROID_STORE_SOURCE).toContain('private var cachedConfig: CachedConfigEntry? = null');
  expect(ANDROID_STORE_SOURCE).toContain('private var cachedFence: CachedFenceEntry? = null');
  expect(ANDROID_STORE_SOURCE).toContain(
    'private var cachedWidgetPresence: CachedWidgetPresenceEntry? = null'
  );

  const configCacheBody = swiftBlock(ANDROID_STORE_SOURCE, 'private fun cachedConfigEntry(');
  expect(configCacheBody).toContain('SystemClock.elapsedRealtime()');
  expect(configCacheBody).toContain('existing.packageName == context.packageName');
  expect(configCacheBody).toContain('existing.ciphertext == ciphertext');
  expect(configCacheBody).toContain('now - existing.cachedAtMs in 0L until CONFIG_CACHE_TTL_MS');
  expect(configCacheBody).toContain('runCatching { value.number("accountEpoch") }.getOrNull()');
  // Missing ciphertext and transient decryption failures are never cached.
  expect(configCacheBody).toContain('if (ciphertext == null)');
  expect(configCacheBody).toContain('if (value == null)');
  // Legacy migration re-reads the committed ciphertext after readProtected returns.
  expect(configCacheBody).toContain('store.getString("protectedContext", null) ?: ciphertext');

  const fenceCacheBody = swiftBlock(ANDROID_STORE_SOURCE, 'private fun cachedFenceEntry(');
  expect(fenceCacheBody).toContain('SystemClock.elapsedRealtime()');
  expect(fenceCacheBody).toContain('existing.packageName == context.packageName');
  expect(fenceCacheBody).toContain('existing.fence == fence');
  expect(fenceCacheBody).toContain('now - existing.cachedAtMs in 0L until CONFIG_CACHE_TTL_MS');
  expect(fenceCacheBody).toContain('runCatching { parsed.number("accountEpoch") }.getOrNull()');

  const hasWidgetsBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun hasWidgets(');
  expect(hasWidgetsBody).toContain('cachedWidgetPresence');
  expect(hasWidgetsBody).toContain('existing.packageName == context.packageName');
  expect(hasWidgetsBody).toContain(
    'now - existing.cachedAtMs in 0L until WIDGET_PRESENCE_CACHE_TTL_MS'
  );
  expect(hasWidgetsBody).toContain('BuildConfig.ANDROID_WIDGET_NAME');
});

it('reads Android current from cached entries and returns a fresh config copy', () => {
  const currentBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun current(context');
  expect(currentBody).toContain('cachedConfigEntry(context)');
  expect(currentBody).toContain('cachedFenceEntry(context)');
  expect(currentBody).toContain('entry.scopeKey == scope && entry.accountEpoch == epoch');
  expect(currentBody).toContain('fence.scopeKey == scope && fence.accountEpoch == epoch');
  expect(currentBody).not.toContain('config(context)');

  const configBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun config(context');
  expect(configBody).toContain('cachedConfigEntry(context)');
  expect(configBody).toContain('JSONObject(it.sanitizedJson)');
});

it('invalidates Android config and widget-presence caches on every mutation', () => {
  for (const declaration of [
    'fun configure(',
    'fun clear(',
    'fun disableBackground(',
    'private fun widgetToken(',
    'private fun terminal(',
  ]) {
    const body = swiftBlock(ANDROID_STORE_SOURCE, declaration);
    expect(body, `${declaration} must invalidate the config cache`).toContain(
      'invalidateConfigCache()'
    );
  }

  const readBody = swiftBlock(ANDROID_STORE_SOURCE, 'private fun readProtected(');
  expect(readBody).toContain('if (name == "protectedContext") invalidateConfigCache()');

  const changedBody = swiftBlock(ANDROID_STORE_SOURCE, 'fun widgetsChanged(');
  expect(changedBody).toContain('invalidateWidgetPresence()');
  expect(changedBody.indexOf('invalidateWidgetPresence()')).toBeGreaterThanOrEqual(0);
  expect(changedBody.indexOf('invalidateWidgetPresence()')).toBeLessThan(
    changedBody.indexOf('schedule(context, replace = true)')
  );
  expect(ANDROID_MODULE_SOURCE).toContain(
    'AsyncFunction("widgetsChanged") { HomeWidgetStore.widgetsChanged(context) }'
  );
  expect(ANDROID_MODULE_SOURCE).not.toContain(
    'AsyncFunction("widgetsChanged") { HomeWidgetStore.schedule(context, replace = true) }'
  );
});

it('validates and converts the widget payload off the Android UI thread', () => {
  const renderBody = swiftBlock(ANDROID_WORKER_SOURCE, 'private fun render(');
  const startTaskBody = swiftBlock(ANDROID_WORKER_SOURCE, 'private fun startTask(');
  const cleanupBody = swiftBlock(ANDROID_WORKER_SOURCE, 'private fun cleanup()');
  const onWorkerThread = withoutUiThreadBlocks(renderBody);
  const uiBlocks = uiThreadBlocks(renderBody).join('\n');

  // Validation and bridge conversion happen on the WorkManager thread after
  // the ReactContext is available, before any UI-thread task start.
  expect(onWorkerThread.match(/HomeWidgetStore\.current\(/g) ?? []).toHaveLength(1);
  expect(onWorkerThread.match(/writableMap\(payload\)/g) ?? []).toHaveLength(1);
  expect(onWorkerThread.indexOf('ready.await(readyRemaining, TimeUnit.NANOSECONDS)')).toBeLessThan(
    onWorkerThread.indexOf('writableMap(payload)')
  );
  expect(onWorkerThread.indexOf('ready.await(readyRemaining, TimeUnit.NANOSECONDS)')).toBeLessThan(
    onWorkerThread.indexOf('HomeWidgetStore.current(')
  );
  expect(onWorkerThread).toContain('val map = writableMap(payload)');
  expect(uiBlocks).toContain('startTask(tasks, events, map)');

  // No store, crypto, IPC or JSON conversion runs inside the UI-thread hops.
  expect(uiBlocks).not.toContain('HomeWidgetStore.current(');
  expect(uiBlocks).not.toContain('writableMap(');
  expect(uiBlocks).not.toContain('jsonMap(');
  expect(uiBlocks).not.toContain('Arguments.makeNativeMap');
  expect(ANDROID_WORKER_SOURCE).not.toContain('Arguments.makeNativeMap');
  expect(ANDROID_WORKER_SOURCE).not.toContain('jsonMap(');

  // startTask receives the prebuilt WritableMap and only starts the headless task.
  expect(ANDROID_WORKER_SOURCE).toContain(
    'private fun startTask(tasks: HeadlessJsTaskContext, events: HeadlessJsTaskEventListener, payload: WritableMap)'
  );
  expect(startTaskBody).toContain(
    'HeadlessJsTaskConfig(BuildConfig.HOME_WIDGET_REFRESH_TASK_KEY, payload, 45_000, true)'
  );
  expect(startTaskBody).not.toContain('HomeWidgetStore.current');
  expect(startTaskBody).not.toContain('writableMap');
  expect(startTaskBody).not.toContain('jsonMap');
  expect(startTaskBody).not.toContain('Arguments.makeNativeMap');
  expect(startTaskBody).not.toContain('JSONObject');

  // One deadline bounds the whole render across the context and task waits.
  expect(renderBody).toContain('val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60)');
  expect(renderBody).toContain('ready.await(readyRemaining, TimeUnit.NANOSECONDS)');
  expect(renderBody).toContain('finished.await(taskRemaining, TimeUnit.NANOSECONDS)');
  expect(renderBody).toContain('if (id == taskId) finished.countDown()');
  expect(renderBody).toContain('payload.getString("scopeKey")');
  expect(renderBody).toContain('payload.getLong("accountEpoch")');
  expect(renderBody).toContain('payload.getString("generation")');
  expect(cleanupBody).toContain('listener?.let { host?.removeReactInstanceEventListener(it) }');
  expect(cleanupBody).toContain('taskListener?.let { taskContext?.removeTaskEventListener(it) }');
  expect(cleanupBody).toContain('contextReady?.countDown()');
});

it('builds Android writable maps in one direct JSON traversal', () => {
  const mapBody = swiftBlock(ANDROID_JSON_SOURCE, 'internal fun writableMap(');
  const arrayBody = swiftBlock(ANDROID_JSON_SOURCE, 'internal fun writableArray(');
  const objectBody = swiftBlock(ANDROID_JSON_SOURCE, 'private fun writeJsonObject(');
  const arrayWriterBody = swiftBlock(ANDROID_JSON_SOURCE, 'private fun writeJsonArray(');
  const conversionSource = [mapBody, arrayBody, objectBody, arrayWriterBody].join('\n');

  // Direct construction from JSONObject/JSONArray without an intermediate
  // Kotlin Map/List tree or a second traversal.
  expect(mapBody).toContain('Arguments.createMap()');
  expect(mapBody).toContain('writeJsonObject(value, map)');
  expect(arrayBody).toContain('Arguments.createArray()');
  expect(arrayBody).toContain('writeJsonArray(value, array)');
  expect(conversionSource).not.toContain('jsonMap');
  expect(conversionSource).not.toContain('jsonValue');
  expect(conversionSource).not.toContain('Arguments.makeNativeMap');
  expect(conversionSource).not.toContain('associateWith');
  expect(conversionSource).not.toContain('.map {');
  expect(conversionSource).not.toContain('toMutableList');

  // Every JSON scalar and container maps straight onto a bridge writer call.
  for (const call of [
    'target.putNull(key)',
    'target.putBoolean(key, item)',
    'target.putInt(key, item)',
    'target.putDouble(key, item.toDouble())',
    'target.putString(key, item)',
    'target.putMap(key, writableMap(item))',
    'target.putArray(key, writableArray(item))',
  ]) {
    expect(objectBody).toContain(call);
  }
  for (const call of [
    'target.pushNull()',
    'target.pushBoolean(item)',
    'target.pushInt(item)',
    'target.pushDouble(item.toDouble())',
    'target.pushString(item)',
    'target.pushMap(writableMap(item))',
    'target.pushArray(writableArray(item))',
  ]) {
    expect(arrayWriterBody).toContain(call);
  }

  // The Expo module keeps using jsonMap so its return type stays unchanged.
  expect(ANDROID_MODULE_SOURCE).toContain('HomeWidgetStore.data(context)?.let { jsonMap(it) }');
  expect(ANDROID_JSON_SOURCE).toContain(
    'internal fun jsonMap(value: JSONObject): Map<String, Any?>'
  );
});

it('keeps iOS mutable widget state only in App Group defaults', () => {
  const mutableKeys =
    /private static let mutableConfigKeys\s*=\s*\[([^\]]*)\]/.exec(STORE_SOURCE)?.[1] ?? '';
  expect(mutableKeys).not.toBe('');
  expect(
    [...mutableKeys.matchAll(/"([^"]+)"/g)]
      .map(match => match[1] ?? '')
      .sort((a, b) => a.localeCompare(b))
  ).toEqual([
    'data',
    'home',
    'locale',
    'presentationTimeline',
    'redrawTimeline',
    'refreshAt',
    'refreshDelay',
  ]);

  const sanitizeBody = swiftBlock(STORE_SOURCE, 'private static func sanitizedConfig(');
  expect(sanitizeBody).toMatch(
    /for key in mutableConfigKeys \{\s*sanitized\.removeValue\(forKey: key\)\s*\}/
  );
  const readBody = swiftBlock(STORE_SOURCE, 'private static func readContext()');
  expect(readBody).toContain('try protectedJSON(keyQuery).map(sanitizedConfig)');
  const writeBody = swiftBlock(STORE_SOURCE, 'private static func writeContext(');
  expect(writeBody).toContain('try writeProtected(keyQuery, sanitizedConfig(config))');

  const configureBody = swiftBlock(STORE_SOURCE, 'static func configure(');
  // Canonical defaults receive the full payload only at configure time; the
  // Keychain config stores credentials and configuration without mutable copies.
  expect(configureBody).toContain('try writeContext(config)');
  expect(configureBody).not.toMatch(/writeProtected\s*\(\s*keyQuery/);
  expect(configureBody).toMatch(/saveJSON\(defaults, config\["data"\], key: "homeWidgetData"\)/);
  expect(configureBody).toMatch(
    /saveJSON\(defaults, config\["home"\], key: "homeWidgetPresentation"\)/
  );
  expect(configureBody).toContain(
    'defaults.set(config["refreshAt"], forKey: "homeWidgetRefreshAt")'
  );
  expect(configureBody).toContain('defaults.set(config["locale"], forKey: "homeWidgetLocale")');
  expect(configureBody).toContain('forKey: "homeWidgetRefreshDelay"');

  const tokenBody = swiftBlock(STORE_SOURCE, 'static func widgetToken(');
  expect(tokenBody).toContain('try writeContext(latest)');
  expect(tokenBody).not.toMatch(/writeProtected\s*\(\s*keyQuery/);

  // Widget readers and background refresh use only the canonical defaults.
  const layoutBody = swiftBlock(STORE_SOURCE, 'static var layoutDirection:');
  expect(layoutBody).toContain('defaults?.string(forKey: "homeWidgetLocale")');
  const policyBody = swiftBlock(STORE_SOURCE, 'static func timelinePolicy(');
  expect(policyBody).toContain('defaults.double(forKey: "homeWidgetRefreshAt")');
  expect(policyBody).toContain('defaults.double(forKey: "homeWidgetRefreshDelay")');
  expect(refreshSnapshotBody).toContain(
    'saveJSON(defaults, ["snapshot": snapshot, "details": details], key: "homeWidgetData")'
  );
  expect(refreshSnapshotBody).toContain('saveJSON(defaults, home, key: "homeWidgetPresentation")');
  expect(refreshSnapshotBody).toContain('defaults.set(refreshAt, forKey: "homeWidgetRefreshAt")');
  expect(refreshSnapshotBody).toContain('forKey: "homeWidgetRefreshDelay"');
  expect(refreshSnapshotBody).not.toContain('writeContext(');
  expect(refreshSnapshotBody).not.toMatch(/writeProtected\s*\(\s*keyQuery/);
  expect(MODULE_SOURCE).toContain('HomeWidgetRefreshStore.readJSON($0, "homeWidgetData")');
});

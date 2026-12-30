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
const CONTRACT_SOURCE = readFileSync(
  new URL('ios/HomeWidgetContract.swift', import.meta.url),
  'utf8'
);
const CONTRACT = JSON.parse(
  readFileSync(new URL('../../plugins/home-widget-contract.json', import.meta.url), 'utf8')
) as {
  widgetName: string;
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
const ANDROID_MODULE_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetRefreshModule.kt',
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

it('pins the shared widget press-marker wire contract', () => {
  expect(CONTRACT).toEqual({
    widgetName: 'ActiveAgentsWidget',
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

it('keeps Android mutable widget state only in dedicated preferences', () => {
  const mutableKeys =
    /private val MUTABLE_CONFIG_KEYS = setOf\(([^)]*)\)/.exec(ANDROID_STORE_SOURCE)?.[1] ?? '';
  expect(mutableKeys).not.toBe('');
  expect(
    [...mutableKeys.matchAll(/"([^"]+)"/g)]
      .map(match => match[1] ?? '')
      .sort((a, b) => a.localeCompare(b))
  ).toEqual(['data', 'refreshAt', 'refreshDelay']);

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

it('keeps iOS mutable widget state only in App Group defaults', () => {
  const mutableKeys =
    /private static let mutableConfigKeys\s*=\s*\[([^\]]*)\]/.exec(STORE_SOURCE)?.[1] ?? '';
  expect(mutableKeys).not.toBe('');
  expect(
    [...mutableKeys.matchAll(/"([^"]+)"/g)]
      .map(match => match[1] ?? '')
      .sort((a, b) => a.localeCompare(b))
  ).toEqual(['data', 'home', 'locale', 'presentationTimeline', 'refreshAt', 'refreshDelay']);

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

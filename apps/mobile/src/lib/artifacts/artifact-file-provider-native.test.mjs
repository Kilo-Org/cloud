/* eslint-disable import/no-nodejs-modules, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, unicorn/prefer-set-has -- Node-only structural test harness over untyped source text, never bundled into the app */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const extensionPath = fileURLToPath(
  new URL(
    '../../../targets/ArtifactsFileProvider/ArtifactsFileProviderExtension.swift',
    import.meta.url
  )
);
const nativeTestPath = fileURLToPath(
  new URL('ArtifactFileProviderNativeTests.swift', import.meta.url)
);
const source = readFileSync(extensionPath, 'utf8');
const nativeTests = readFileSync(nativeTestPath, 'utf8');

function swiftFunctionBodyIn(text, signature) {
  const start = text.indexOf(signature);
  assert.notEqual(start, -1, `Swift source declares no "${signature}"`);
  let depth = 0;
  for (let index = start + signature.length - 1; index < text.length; index += 1) {
    const character = text[index];
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start + signature.length, index);
      }
    }
  }
  throw new Error(`unterminated ${signature}`);
}

const swiftFunctionBody = signature => swiftFunctionBodyIn(source, signature);

const bodies = {
  indexes: swiftFunctionBody('private struct ManifestIndexes {'),
  snapshot: swiftFunctionBody('private struct ManifestSnapshot {'),
  load: swiftFunctionBody('private func loadSnapshot() -> ManifestSnapshot? {'),
  read: swiftFunctionBody('private func readSnapshot('),
  clear: swiftFunctionBody('private func clearCache() {'),
  session: swiftFunctionBody('func session(id: String) -> ArtifactManifest.Session? {'),
  file: swiftFunctionBody(
    'func file(sessionId: String, fileId: String) -> ArtifactManifest.File? {'
  ),
  fileItem: swiftFunctionBody('func fileItem('),
  fetchItem: swiftFunctionBody('func fetchItem('),
  resolvedFilenames: swiftFunctionBody('private func resolvedFilenames('),
  items: swiftFunctionBody('func items(in container: ArtifactItemIdentifier) -> [ArtifactItem] {'),
  bulk: swiftFunctionBody('private static func bulkAttributes('),
  stage: swiftFunctionBody(
    'private static func stage(source: URL, filename: String) throws -> URL {'
  ),
  reaper: swiftFunctionBody('final class StagedCopyReaper: @unchecked Sendable {'),
  invalidate: swiftFunctionBody('func invalidate() {'),
  invalidateCache: swiftFunctionBody('func invalidateCache() {'),
};

function sourceShape() {
  const lockFreeLoad = (() => {
    const lock = bodies.load.indexOf('lock.lock()');
    const unlock = bodies.load.indexOf('lock.unlock()', lock);
    if (lock === -1 || unlock === -1) {
      return false;
    }
    const region = bodies.load.slice(lock, unlock);
    return (
      !region.includes('isWithheld') &&
      !region.includes('stamp(of:') &&
      !region.includes('Data(contentsOf:') &&
      !region.includes('JSONDecoder') &&
      bodies.load.indexOf('Self.stamp(of: url)') < lock &&
      !bodies.load.includes('Data(contentsOf:') &&
      !bodies.load.includes('JSONDecoder')
    );
  })();
  const lockFreeRead = (() => {
    const lock = bodies.read.indexOf('lock.lock()');
    if (lock === -1) {
      return false;
    }
    const before = bodies.read.slice(0, lock);
    return (
      before.includes('Data(contentsOf: url)') &&
      before.includes('JSONDecoder().decode(ArtifactManifest.self') &&
      before.includes('Self.stamp(of: url)') &&
      !before.includes('lock.lock()')
    );
  })();
  const snapshotGenerationChecks =
    bodies.resolvedFilenames.match(/cachedSnapshot\?\.generation == generation/gu) ?? [];
  const indexedLookup =
    bodies.snapshot.includes('indexes.sessionsById[id]') &&
    bodies.snapshot.includes('indexes.filesBySessionId[sessionId]?[fileId]') &&
    bodies.session.includes('loadSnapshot()?.sessionMatching(id: id)') &&
    bodies.file.includes('loadSnapshot()?.fileMatching(sessionId: sessionId, fileId: fileId)') &&
    !bodies.snapshot.includes('.first(') &&
    !bodies.snapshot.includes('.first {') &&
    !source.includes('sessions.first(where:') &&
    !source.includes('files.first {');
  return {
    indexedLookup,
    firstMatchIndex:
      bodies.indexes.includes('guard sessions[session.id] == nil else {') &&
      bodies.indexes.includes('for file in session.files where byId[file.id] == nil {'),
    snapshotPerLookup:
      bodies.fileItem.includes('guard let snapshot = loadSnapshot(),') &&
      bodies.fetchItem.includes('guard let snapshot = loadSnapshot(),') &&
      bodies.fileItem.includes('snapshot: snapshot') &&
      bodies.fetchItem.includes('snapshot: snapshot') &&
      source.includes('mirror.fileItem(sessionId: sessionId, fileId: fileId)') &&
      source.includes('mirror.fetchItem(sessionId: sessionId, fileId: fileId)'),
    lockFreeIO: lockFreeLoad && lockFreeRead,
    fileIdentityChecked:
      bodies.read.includes('let before = Self.stamp(of: url)') &&
      bodies.read.indexOf('let before = Self.stamp(of: url)') <
        bodies.read.indexOf('Data(contentsOf: url)') &&
      bodies.read.indexOf('Data(contentsOf: url)') <
        bodies.read.indexOf('let after = Self.stamp(of: url)') &&
      bodies.read.includes('after == before'),
    generationGuarded:
      bodies.load.includes('let startGeneration = cacheGeneration') &&
      bodies.read.includes('if cacheGeneration == startGeneration {') &&
      bodies.read.includes('cacheGeneration &+= 1') &&
      bodies.read.includes('pending.withGeneration(cacheGeneration)') &&
      bodies.read.includes('let current = cachedSnapshot') &&
      bodies.read.includes('return pending') &&
      bodies.clear.includes('cacheGeneration &+= 1') &&
      bodies.invalidateCache.includes('clearCache()') &&
      bodies.resolvedFilenames.includes('snapshot.generation') &&
      snapshotGenerationChecks.length === 2 &&
      !bodies.resolvedFilenames.includes('cachedManifest'),
    lockWithheldChecked:
      bodies.load.includes('ArtifactLockState.isWithheld()') &&
      bodies.load.indexOf('ArtifactLockState.isWithheld()') <
        bodies.load.indexOf('Self.manifestURL()') &&
      bodies.load.indexOf('ArtifactLockState.isWithheld()') <
        bodies.load.indexOf('cachedSnapshot') &&
      bodies.read.includes('if ArtifactLockState.isWithheld() {'),
    bulkEnumeration:
      bodies.items.includes('let root = Self.rootURL()') &&
      (bodies.items.match(/Self\.rootURL\(\)/gu) ?? []).length === 1 &&
      bodies.items.includes('Self.bulkAttributes(') &&
      !/fileAttributes\s*\(\s*sessionId:/u.test(bodies.items) &&
      !bodies.items.includes('fileURL(') &&
      !bodies.bulk.includes('rootURL()') &&
      bodies.bulk.includes(
        'guard ArtifactPath.isSafePath(sessionId: sessionId, fileId: file.id) else {'
      ) &&
      bodies.bulk.includes('byParent[url.deletingLastPathComponent(), default: []].append(') &&
      bodies.bulk.includes('manager.contentsOfDirectory(') &&
      bodies.bulk.includes('includingPropertiesForKeys: Array(keys)') &&
      bodies.bulk.includes('Self.attributes(at: pending.url)'),
    throttledStaging:
      bodies.stage.includes('StagedCopyReaper.shared.requestReap(in: root)') &&
      bodies.stage.includes('StagedCopyReaper.shared.markActive(directory)') &&
      bodies.stage.includes('defer { StagedCopyReaper.shared.unmarkActive(directory) }') &&
      !bodies.stage.includes('contentsOfDirectory') &&
      !bodies.stage.includes('removeItem') &&
      !source.includes('reapStagedCopies(in: root)') &&
      bodies.reaper.includes('queue.async') &&
      bodies.reaper.includes('private var lastAttempt: Date?') &&
      bodies.reaper.includes('private var scheduled = false') &&
      bodies.reaper.includes('private var retryNeeded = false') &&
      bodies.reaper.includes('private var generation: UInt64 = 0') &&
      bodies.reaper.includes('retryNeeded ? Self.retryInterval : Self.reapInterval') &&
      bodies.reaper.includes('self.retryNeeded = failed') &&
      bodies.reaper.includes('static let stagedCopyLifetime: TimeInterval = 15 * 60') &&
      bodies.reaper.includes('if created < cutoff {') &&
      bodies.reaper.includes('if active || staleGeneration {') &&
      bodies.reaper.includes('generation &+= 1') &&
      bodies.invalidate.includes('StagedCopyReaper.shared.reset()'),
    boundedCaches:
      source.includes('static let maxCachedSessions = 64') &&
      source.includes('static let filenameCacheTTL: TimeInterval = 5 * 60') &&
      source.includes('static let snapshotCacheTTL: TimeInterval = 5 * 60') &&
      source.includes('while filenameCache.count > Self.maxCachedSessions') &&
      source.includes('filenameCache.removeValue(forKey: oldest)') &&
      bodies.load.includes('now.timeIntervalSince(cached.createdAt) < Self.snapshotCacheTTL') &&
      source.includes('static let maxActiveDirectories') === false,
  };
}

function estimateWork(shape, workload) {
  const { sessions, filesPerSession, lookups, enumerations, fetches, stagingEntries } = workload;
  const sessionFiles = sessions * filesPerSession;
  const indexBuild = shape.snapshotPerLookup ? sessions + sessionFiles : 0;
  const lookupWork = shape.indexedLookup ? lookups : lookups * (sessions + filesPerSession);
  const enumerationWork = shape.bulkEnumeration
    ? enumerations * (2 + filesPerSession)
    : enumerations * filesPerSession * (1 + 1);
  const fetchWork = shape.throttledStaging ? fetches + stagingEntries : fetches * stagingEntries;
  return indexBuild + lookupWork + enumerationWork + fetchWork;
}

test('keeps the provider runtime logic covered by deterministic Swift checks', () => {
  for (const required of [
    'ArtifactPath.isSafeComponent',
    'ArtifactFileName.unique',
    'ArtifactItemIdentifier',
    'ArtifactItem.contentVersion',
    'ArtifactMirror.maxCachedSessions',
    'StagedCopyReaper.shared.reset()',
  ]) {
    assert.ok(nativeTests.includes(required), `Swift checks must cover ${required}`);
  }
});

test('indexes manifest sessions and files once per immutable snapshot', () => {
  const shape = sourceShape();
  assert.equal(shape.indexedLookup, true, 'lookups must use snapshot indexes');
  assert.equal(shape.firstMatchIndex, true, 'indexes must keep first-match semantics');
  assert.equal(shape.snapshotPerLookup, true, 'callbacks must share one snapshot');
});

test('keeps lock-state probes, filesystem reads and decoding outside the lock', () => {
  const shape = sourceShape();
  assert.equal(shape.lockFreeIO, true, 'blocking work must run outside NSLock');
  assert.equal(shape.fileIdentityChecked, true, 'reads must check file identity');
});

test('prevents stale publication after invalidation, withholding or replacement', () => {
  const shape = sourceShape();
  assert.equal(shape.generationGuarded, true, 'publication must check generation');
  assert.equal(shape.lockWithheldChecked, true, 'lock state gates serving and publishing');
  assert.equal(shape.boundedCaches, true, 'caches must stay bounded and expire');
});

test('batches session metadata and throttles staging cleanup', () => {
  const shape = sourceShape();
  assert.equal(shape.bulkEnumeration, true, 'enumeration must batch metadata');
  assert.equal(shape.throttledStaging, true, 'fetch must schedule throttled cleanup');
});

test('keeps deterministic structural work counts on the optimized path', () => {
  const shape = sourceShape();
  const workload = {
    sessions: 80,
    filesPerSession: 60,
    lookups: 720,
    enumerations: 40,
    fetches: 240,
    stagingEntries: 160,
  };
  const optimized = estimateWork(shape, workload);
  const baseline = estimateWork(
    {
      snapshotPerLookup: false,
      indexedLookup: false,
      bulkEnumeration: false,
      throttledStaging: false,
    },
    workload
  );
  assert.ok(
    optimized * 4 <= baseline,
    `optimized work count ${optimized} must be at most a quarter of baseline ${baseline}`
  );
  for (const key of [
    'indexedLookup',
    'snapshotPerLookup',
    'lockFreeIO',
    'fileIdentityChecked',
    'generationGuarded',
    'lockWithheldChecked',
    'bulkEnumeration',
    'throttledStaging',
    'boundedCaches',
  ]) {
    assert.equal(shape[key], true, `structural work-count guard lost ${key}`);
  }
});

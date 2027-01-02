// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  type ArtifactMirrorFile,
  type ArtifactMirrorManifest,
  type ArtifactMirrorSession,
} from '@/lib/artifacts/artifact-mirror-manifest';

// Contract guard for the Android DocumentsProvider in
// `modules/artifacts-provider`.
//
// DocumentsUI and the JS bridge depend on facts no host without a device can
// execute: the manifest authority, the signature-level permission, the
// DOCUMENTS_PROVIDER intent filter, the class names the module config and the
// module manifest agree on, the read-only refusal at every write-back entry
// point, and the mirror layout and manifest keys the Kotlin parser reads out of
// `apps/mobile/src/lib/artifacts/artifact-mirror.ts` and
// `artifact-mirror-manifest.ts`. A rename or a manifest edit fails here instead
// of on a device.

const MODULE_DIRECTORY = new URL('../../../modules/artifacts-provider/', import.meta.url);
const PROVIDER_PACKAGE = 'com.kilocode.artifactsprovider';
const PROVIDER_MODULE_CLASS = `${PROVIDER_PACKAGE}.ArtifactsProviderModule`;
const PROVIDER_CLASS = `${PROVIDER_PACKAGE}.ArtifactsDocumentsProvider`;
const LOCK_STORE_CLASS = `${PROVIDER_PACKAGE}.ArtifactsLockStore`;
const READ_ONLY_ENTRY_POINTS = [
  'createDocument',
  'deleteDocument',
  'renameDocument',
  'moveDocument',
];

const ARTIFACT_MIRROR_CONTRACT: {
  mirrorDirectoryName: string;
  sessionsDirectoryName: string;
  manifestFileName: string;
  manifestVersion: number;
  manifestKeys: Record<string, string>;
} = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../../plugins/artifact-mirror-contract.json', import.meta.url)),
    'utf8'
  )
);

const MIRROR_DIRECTORY_NAME = ARTIFACT_MIRROR_CONTRACT.mirrorDirectoryName;
const MIRROR_SESSIONS_DIR_NAME = ARTIFACT_MIRROR_CONTRACT.sessionsDirectoryName;
const MIRROR_MANIFEST_FILE_NAME = ARTIFACT_MIRROR_CONTRACT.manifestFileName;

const readModuleFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, MODULE_DIRECTORY)), 'utf8');

const androidBuildGradle = readModuleFile('android/build.gradle');

/** BuildConfig field for one manifest key, matching build.gradle's naming. */
function manifestKeyField(key: string): string {
  const screamingSnake = key.replaceAll(/([a-z0-9])([A-Z])/gu, '$1_$2').toUpperCase();
  return `ARTIFACT_MIRROR_KEY_${screamingSnake}`;
}

const kotlinSourcePath = (className: string): string =>
  `android/src/main/java/${className.replaceAll('.', '/')}.kt`;

/** A Kotlin function body: the text between its opening and matching braces. */
function functionBody(source: string, name: string): string {
  const signature = new RegExp(String.raw`fun\s+${name}\s*\(`).exec(source);
  if (signature === null) {
    return '';
  }
  const open = source.indexOf('{', signature.index);
  if (open === -1) {
    return '';
  }
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, index);
      }
    }
  }
  return '';
}

const moduleConfig: {
  platforms: string[];
  android: { modules: string[] };
} = JSON.parse(readModuleFile('expo-module.config.json'));
const manifestXml = readModuleFile('android/src/main/AndroidManifest.xml');
const providerSource = readModuleFile(kotlinSourcePath(PROVIDER_CLASS));
const lockStoreSource = readModuleFile(kotlinSourcePath(LOCK_STORE_CLASS));
const moduleSource = readModuleFile(kotlinSourcePath(PROVIDER_MODULE_CLASS));
const appConfigSource = readFileSync(
  fileURLToPath(new URL('../../../app.config.ts', import.meta.url)),
  'utf8'
);

describe('artifacts DocumentsProvider contract', () => {
  it('registers the Android platform with the module class its source declares', () => {
    // `apple` is the File Provider module slice s6 adds; this guard covers the
    // Android half and `artifacts-file-provider-contract.test.ts` the iOS half.
    expect(moduleConfig.platforms).toEqual(['apple', 'android']);
    expect(moduleConfig.android.modules).toEqual([PROVIDER_MODULE_CLASS]);
    expect(moduleSource).toContain('class ArtifactsProviderModule : Module()');
    expect(moduleSource).toContain('Name("ArtifactsProvider")');
  });

  it('declares the provider class the module manifest names, read-only', () => {
    expect(manifestXml).toContain(`android:name="${PROVIDER_CLASS}"`);
    expect(providerSource).toContain('class ArtifactsDocumentsProvider : DocumentsProvider()');
  });

  it('scopes the provider to the application id', () => {
    expect(manifestXml).toContain(`android:authorities="\${applicationId}.artifacts"`);
    // app.config.ts reads the package from the mirror `universal-link-paths.test.ts` pins.
    const androidPackage = /package:\s*(ANDROID_PACKAGE_NAME),/.exec(appConfigSource);
    expect(androidPackage?.[1]).toBe('ANDROID_PACKAGE_NAME');
    // The runtime authority must equal the manifest's `${applicationId}.artifacts`.
    expect(providerSource).toContain('private const val AUTHORITY_SUFFIX = ".artifacts"');
    expect(providerSource).toContain('context.packageName + AUTHORITY_SUFFIX');
  });

  it('opens only to the system file browser through the documents intent filter', () => {
    expect(manifestXml).toContain('android:permission="android.permission.MANAGE_DOCUMENTS"');
    expect(manifestXml).toContain('android:exported="true"');
    expect(manifestXml).toContain('android:grantUriPermissions="true"');
    expect(manifestXml).toContain(
      '<action android:name="android.content.action.DOCUMENTS_PROVIDER" />'
    );
  });

  it('serves one local root titled Kilo with no create or delete flag', () => {
    expect(providerSource).toContain('const val ROOT_ID = "kilo"');
    expect(providerSource).toContain('private const val ROOT_TITLE = "Kilo"');
    expect(providerSource).toContain('Root.FLAG_LOCAL_ONLY');
  });

  it('refuses every write-back entry point', () => {
    for (const entryPoint of READ_ONLY_ENTRY_POINTS) {
      expect(providerSource).toContain(`override fun ${entryPoint}(`);
    }
    expect(providerSource).toContain('throw FileNotFoundException(READ_ONLY_MESSAGE)');
    expect(providerSource).toContain('private const val READ_ONLY_FLAGS = 0');
    expect(providerSource).toContain('row.add(Document.COLUMN_FLAGS, READ_ONLY_FLAGS)');
  });

  it('returns an empty cursor for a missing or unreadable manifest', () => {
    expect(providerSource).toContain('if (!manifest.isFile)');
    expect(providerSource).toContain('return emptyList()');
    expect(providerSource).toContain('Log.w(TAG, "Ignoring unreadable artifact manifest", error)');
  });

  it('notifies the roots URI from the JS bridge', () => {
    expect(moduleSource).toContain('Function("notifyArtifactsChanged")');
    expect(moduleSource).toContain('notifyRoots(context)');
    expect(moduleSource).toContain(
      'notifyChange(ArtifactsDocumentsProvider.rootsUri(current), null)'
    );
    expect(providerSource).toContain(
      'fun rootsUri(context: Context): Uri = DocumentsContract.buildRootsUri(authority(context))'
    );
  });

  it('withholds every read behind Biometric App Lock', () => {
    // All read entry points (queryChildDocuments, queryDocument,
    // getDocumentType, openDocument) resolve the mirror through readSessions;
    // the lock guard must run before the cache or the manifest can answer.
    const body = functionBody(providerSource, 'readSessions');
    const guard = body.indexOf('ArtifactsLockStore.isWithheld(current)');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(body.indexOf('manifest.isFile'));
    expect(guard).toBeLessThan(body.indexOf('cachedManifestStamp'));
    // Withheld reads clear the cache and return an empty location.
    expect(body).toMatch(
      /if \(ArtifactsLockStore\.isWithheld\(current\)\) \{[\s\S]*?cachedSessions = null[\s\S]*?cachedManifestStamp = null[\s\S]*?return emptyList\(\)/
    );
  });

  it('starts hidden and withholds absent or unsettled lock terms', () => {
    // The visibility flag is process-local and starts false, so a headless
    // DocumentsProvider query cannot expose the mirror before the app reports
    // an unlocked launch.
    expect(lockStoreSource).toContain('private var visible = false');
    expect(lockStoreSource).not.toMatch(/putBoolean\([^)]*visible/);
    expect(lockStoreSource).toContain('private const val KEY_LOCK_ENABLED = "lock_enabled"');
    expect(lockStoreSource).toContain(
      'private const val KEY_LOCK_INTERVAL_MS = "lock_interval_ms"'
    );
    expect(lockStoreSource).toContain(
      'private const val KEY_BACKGROUNDED_AT_ELAPSED_MS = "backgrounded_at_elapsed_ms"'
    );
    expect(lockStoreSource).toContain(
      'private const val KEY_BACKGROUNDED_BOOT_COUNT = "backgrounded_boot_count"'
    );
    // The legacy wall-clock key is still recognised so an upgraded install
    // with a persisted wall-clock window fails closed until it is cleared.
    expect(lockStoreSource).toContain(
      'private const val KEY_BACKGROUNDED_AT_MS = "backgrounded_at_ms"'
    );
    expect(lockStoreSource).toContain('private const val KEY_CLEAR_FENCED = "clear_fenced"');
    // The grace-period window uses the monotonic elapsed-realtime clock, which
    // advances during deep sleep and ignores wall-clock changes, rather than
    // System.currentTimeMillis().
    expect(lockStoreSource).toContain('import android.os.SystemClock');
    expect(lockStoreSource).toContain('import android.provider.Settings');
    expect(lockStoreSource).not.toContain('System.currentTimeMillis');
    expect(lockStoreSource).toContain('SystemClock.elapsedRealtime()');
    expect(lockStoreSource).toContain('Settings.Global.BOOT_COUNT');
    expect(lockStoreSource).toContain('fun recordBackgrounded(');
    expect(lockStoreSource).toContain('now: Long = SystemClock.elapsedRealtime()');
    // An absent persisted switch is unsettled, not disabled: withhold until
    // the app pushes settled terms. Lock off serves unchanged; lock on
    // withholds until this launch is marked visible, and once backgrounded
    // withholds for a negative clock or elapsed interval.
    const loadBody = functionBody(lockStoreSource, 'ensureLoadedLocked');
    expect(loadBody).toContain('if (prefs.contains(KEY_LOCK_ENABLED)) {');
    expect(loadBody).toContain('} else {\n      null\n    }');
    expect(loadBody).toContain('prefs.contains(KEY_BACKGROUNDED_AT_ELAPSED_MS)');
    expect(loadBody).toContain('prefs.contains(KEY_BACKGROUNDED_BOOT_COUNT)');
    expect(loadBody).toContain('legacyBackgroundedWindow = prefs.contains(KEY_BACKGROUNDED_AT_MS)');
    expect(loadBody).toContain('clearFenced = prefs.getBoolean(KEY_CLEAR_FENCED, false)');
    expect(lockStoreSource).toContain('val enabled = lockEnabled ?: return true');
    expect(lockStoreSource).toContain('if (!enabled) {');
    expect(lockStoreSource).toContain('if (legacyBackgroundedWindow) {');
    expect(lockStoreSource).toContain('if (!visible) {');
    expect(lockStoreSource).toContain('requiresBootCount()');
    expect(lockStoreSource).toContain('backgroundedBootCount != effectiveBootCount');
    const withheldBody = functionBody(lockStoreSource, 'isWithheld');
    // The clear fence withholds before the lock switch, persistence failure or
    // visibility is consulted.
    const clearFenceGuard = withheldBody.indexOf(
      'if (clearFenced || clearFencePersistenceFailed) {'
    );
    expect(clearFenceGuard).toBeGreaterThan(-1);
    expect(clearFenceGuard).toBeLessThan(withheldBody.indexOf('if (persistenceFailed) {'));
    expect(clearFenceGuard).toBeLessThan(
      withheldBody.indexOf('val enabled = lockEnabled ?: return true')
    );
    expect(clearFenceGuard).toBeLessThan(withheldBody.indexOf('if (!visible) {'));
    expect(withheldBody).toContain('if (legacyBackgroundedWindow) {');
    expect(withheldBody).toMatch(/if \(legacyBackgroundedWindow\) \{[\s\S]*?return true/);
    expect(withheldBody).toMatch(
      /requiresBootCount\(\)[\s\S]*?backgroundedBootCount != effectiveBootCount[\s\S]*?return true/
    );
    expect(withheldBody).toContain('val elapsed = now - backgroundedAt');
    expect(withheldBody).toContain('return elapsed < 0 || elapsed >= lockIntervalMs');
    // Legacy wall-clock-only windows and reboot-mismatched windows stay
    // withheld; a snapshot write clears the legacy key.
    const writeBody = functionBody(lockStoreSource, 'writeSnapshot');
    expect(writeBody).toContain('editor.remove(KEY_BACKGROUNDED_AT_MS)');
    expect(writeBody).toContain('putLong(KEY_BACKGROUNDED_AT_ELAPSED_MS');
    expect(writeBody).toContain('putInt(KEY_BACKGROUNDED_BOOT_COUNT');
  });

  it('keeps the background window owned by the foreground lifecycle and lock terms', () => {
    // A foreground visibility update may close a leftover window, but only
    // after confirming the app is foregrounded: a late `true` that lands just
    // after the activity backgrounds must not erase the running window. No
    // disk commit happens on the calling thread.
    const visibleBody = functionBody(lockStoreSource, 'setVisible');
    expect(visibleBody).toContain('if (visible && foreground && hasBackgroundWindowLocked()) {');
    expect(visibleBody).toContain('clearBackgroundWindowLocked()');
    expect(visibleBody).not.toContain('commit');

    // The foreground return closes the window without changing visibility;
    // the JS status edge re-pushes visibility on the foreground transition.
    const foregroundBody = functionBody(lockStoreSource, 'onForeground');
    expect(foregroundBody).toContain('foreground = true');
    expect(foregroundBody).toContain('clearBackgroundWindowLocked()');
    expect(foregroundBody).not.toContain('visible = false');

    // Every background transition records the timestamp even while the lock is
    // off or unsettled, and enabling the lock while backgrounded starts a
    // window if none exists.
    const backgroundBody = functionBody(lockStoreSource, 'recordBackgrounded');
    expect(backgroundBody).not.toContain('getBoolean(KEY_LOCK_ENABLED, false)');
    expect(backgroundBody).toContain('foreground = false');
    expect(backgroundBody).toContain('backgroundedAtElapsedMs = now');
    expect(backgroundBody).toContain('backgroundedBootCount = effectiveBootCount');
    const lockBody = functionBody(lockStoreSource, 'setLock');
    expect(lockBody).toContain('!foreground -> if (!hasBackgroundWindowLocked()) {');
    expect(lockBody).toContain('backgroundedAtElapsedMs = SystemClock.elapsedRealtime()');
    expect(lockBody).toContain('backgroundedBootCount = readBootCount(context)');
    for (const body of [lockBody, visibleBody, foregroundBody, backgroundBody]) {
      expect(body).not.toContain('clearFenced =');
    }
  });

  it('writes lock terms off the main thread and fails closed on a rejected write', () => {
    const lockBody = functionBody(lockStoreSource, 'setLock');
    expect(lockBody).not.toContain('.commit()');
    expect(lockBody).toContain('persistLocked(context)');
    expect(lockStoreSource).toContain('Executors.newSingleThreadExecutor');
    expect(lockStoreSource).toContain('writes.execute');
    expect(lockStoreSource).toContain('val persisted = writeSnapshot(appContext, snapshot)');
    expect(lockStoreSource).toContain(
      'persistenceFailed = !persisted && snapshot.enabled != false'
    );
    expect(lockStoreSource).toContain('if (persistenceFailed) {');
    expect(lockStoreSource).toContain('if (!persisted && snapshot.clearFenced) {');
    expect(lockStoreSource).toContain('clearFencePersistenceFailed = true');
    expect(lockStoreSource).toContain('clearFencePersistenceFailed = false');
    const writeBody = functionBody(lockStoreSource, 'writeSnapshot');
    expect(writeBody).toContain('if (editor.commit()) {');
    expect(writeBody).toContain('editor.putBoolean(KEY_CLEAR_FENCED, true)');
    expect(writeBody).toContain('editor.remove(KEY_CLEAR_FENCED)');
    const setFencedBody = functionBody(lockStoreSource, 'setClearFenced');
    expect(setFencedBody).toContain('clearFenced = fenced');
    expect(setFencedBody).toContain('persistLocked(context)');
    // A retry of the same fence value still persists when the previous fence
    // write failed, while a no-op transition still skips disk work.
    expect(setFencedBody).toContain('if (!changed && !clearFencePersistenceFailed) {');
    expect(setFencedBody).toContain('return changed');
    const isFencedBody = functionBody(lockStoreSource, 'isClearFenced');
    expect(isFencedBody).toContain('return clearFenced || clearFencePersistenceFailed');
  });

  it('exposes the lock bridge and follows the Android activity lifecycle', () => {
    expect(moduleSource).toContain('Function("setArtifactsProviderLock")');
    expect(moduleSource).toContain('Function("setArtifactsProviderVisible")');
    expect(moduleSource).toContain('Function("setArtifactsProviderFenced")');
    expect(moduleSource).toContain('Function("isArtifactsProviderFenced")');
    expect(moduleSource).toContain(
      'ArtifactsLockStore.setLock(current, enabled, intervalMs.toLong())'
    );
    expect(moduleSource).toContain('ArtifactsLockStore.setVisible(current, visible)');
    expect(moduleSource).toContain('ArtifactsLockStore.setClearFenced(current, fenced)');
    expect(moduleSource).toContain('ArtifactsLockStore.isClearFenced(context)');
    expect(moduleSource).toContain('if (ArtifactsLockStore.setClearFenced(current, fenced)) {');
    expect(moduleSource).toContain('OnActivityEntersBackground');
    expect(moduleSource).toContain('ArtifactsLockStore.recordBackgrounded(current)');
    expect(moduleSource).toContain('OnActivityEntersForeground');
    expect(moduleSource).toContain('ArtifactsLockStore.onForeground(current)');
    expect(moduleSource).not.toContain('if (ArtifactsLockStore.onForeground(current))');
  });
});

// The manifest is memoised so a browse that resolves one document at a time does
// not re-read and re-parse the whole index for every row. The stamp is the
// manifest file's `lastModified()` plus `length()`: the mirror rewrites
// `manifest.json` wholesale, so both change together on every rewrite.
describe('artifacts manifest cache', () => {
  const body = functionBody(providerSource, 'readSessions');

  it('keys the parsed sessions on the manifest file stamp', () => {
    // A cached-sessions field behind a stamp pair of the file's `lastModified()`
    // and `length()`.
    expect(providerSource).toContain('private var cachedSessions: List<ManifestSession>?');
    expect(body).toContain('cachedSessions');
    expect(body).toContain('cachedManifestStamp');
    expect(body).toContain('manifest.lastModified()');
    expect(body).toContain('manifest.length()');
  });

  it('serves the cached list while the stamp is unchanged', () => {
    // The stamp comparison short-circuits to the stored list, so an unchanged
    // file is never read or parsed again.
    expect(body).toMatch(/stamp == cachedManifestStamp[\s\S]*?return cached/);
  });

  it('never serves a stale cache for a missing, locked or unreadable manifest', () => {
    // The lock path and both failure paths invalidate the cache before
    // returning `emptyList()`: a missing, locked or unreadable index is an empty
    // location, never a stale one.
    expect(body.match(/cachedSessions = null/g)).toHaveLength(3);
    expect(body.match(/cachedManifestStamp = null/g)).toHaveLength(3);
    expect(body).toContain('if (!manifest.isFile)');
    expect(body).toContain('Log.w(TAG, "Ignoring unreadable artifact manifest", error)');
  });

  it('lists a session folder from one manifest read', () => {
    // `queryChildDocuments` used to read the manifest once per branch; one local
    // now feeds both the root listing and the parent-session lookup.
    const childBody = functionBody(providerSource, 'queryChildDocuments');
    expect(childBody.match(/readSessions\(\)/g)).toHaveLength(1);
  });
});

// An inline manifest of the shape `artifactMirrorManifestSchema` writes. The
// type annotations are the compile-time half of the contract: an object literal
// with a key the schema has no home for fails `pnpm typecheck`, and a key the
// schema requires and the fixture lacks does too.
const MIRROR_MANIFEST_FILE: ArtifactMirrorFile = {
  id: 'file-1',
  name: 'report.md',
  mime: 'text/markdown',
  size: 2048,
};
const MIRROR_MANIFEST_SESSION: ArtifactMirrorSession = {
  id: 'session-1',
  title: 'Runtime settings audit',
  updatedAt: '2026-09-16T00:00:00.000Z',
  files: [MIRROR_MANIFEST_FILE],
};
const MIRROR_MANIFEST_EMPTY_SESSION: ArtifactMirrorSession = {
  id: 'session-2',
  title: 'Session without artifacts',
  updatedAt: '2026-09-16T00:00:01.000Z',
  files: [],
};
const MIRROR_MANIFEST: ArtifactMirrorManifest = {
  version: 1,
  updatedAt: '2026-09-16T00:00:01.000Z',
  sessions: [MIRROR_MANIFEST_SESSION, MIRROR_MANIFEST_EMPTY_SESSION],
};

// Every manifest key the Kotlin parser reads.
const PARSED_MANIFEST_KEYS = [
  'version',
  'sessions',
  'id',
  'title',
  'files',
  'name',
  'mime',
  'size',
];

describe('artifacts mirror manifest contract', () => {
  it('derives the Android BuildConfig layout and manifest version from the shared contract', () => {
    expect(androidBuildGradle).toContain('import groovy.json.JsonSlurper');
    expect(androidBuildGradle).toContain(
      "new File(projectDir, '../../../plugins/artifact-mirror-contract.json')"
    );
    expect(androidBuildGradle).toContain('buildFeatures { buildConfig true }');
    expect(androidBuildGradle).toContain(
      "buildConfigField 'String', 'ARTIFACT_MIRROR_DIRECTORY_NAME', JsonOutput.toJson(mirrorDirectoryName)"
    );
    expect(androidBuildGradle).toContain(
      "buildConfigField 'String', 'ARTIFACT_MIRROR_SESSIONS_DIRECTORY_NAME', JsonOutput.toJson(sessionsDirectoryName)"
    );
    expect(androidBuildGradle).toContain(
      "buildConfigField 'String', 'ARTIFACT_MIRROR_MANIFEST_FILE_NAME', JsonOutput.toJson(manifestFileName)"
    );
    expect(androidBuildGradle).toContain(
      `buildConfigField 'int', 'ARTIFACT_MIRROR_MANIFEST_VERSION', "\${manifestVersion}"`
    );
    expect(MIRROR_DIRECTORY_NAME).toBe('artifacts');
    expect(MIRROR_SESSIONS_DIR_NAME).toBe('sessions');
    expect(MIRROR_MANIFEST_FILE_NAME).toBe('manifest.json');
    expect(ARTIFACT_MIRROR_CONTRACT.manifestVersion).toBe(MIRROR_MANIFEST.version);

    expect(providerSource).toContain('BuildConfig.ARTIFACT_MIRROR_DIRECTORY_NAME');
    expect(providerSource).toContain('BuildConfig.ARTIFACT_MIRROR_SESSIONS_DIRECTORY_NAME');
    expect(providerSource).toContain('BuildConfig.ARTIFACT_MIRROR_MANIFEST_FILE_NAME');
    expect(providerSource).toContain('BuildConfig.ARTIFACT_MIRROR_MANIFEST_VERSION');
    // `<filesDir>/artifacts/sessions/<sessionId>/<fileId>`, built from the
    // manifest's ids: the display name never reaches the filesystem.
    expect(providerSource).toContain(
      'File(File(artifactsDirectory, BuildConfig.ARTIFACT_MIRROR_SESSIONS_DIRECTORY_NAME), sessionId)'
    );
    // The provider must not re-declare the layout or version literals.
    for (const literal of [
      `"${MIRROR_DIRECTORY_NAME}"`,
      `"${MIRROR_SESSIONS_DIR_NAME}"`,
      `"${MIRROR_MANIFEST_FILE_NAME}"`,
      'private const val ARTIFACTS_DIRECTORY_NAME',
      'private const val SESSIONS_DIRECTORY_NAME',
      'private const val MANIFEST_FILE_NAME',
      'private const val SUPPORTED_MANIFEST_VERSION',
    ]) {
      expect(providerSource).not.toContain(literal);
    }
  });

  it('serves a manifest entry only while its bytes are a file', () => {
    // The index is written last and pruned by the next sync, so an entry can
    // outlive its bytes. Such an entry is not a document: DocumentsUI would
    // list the row, the open would fail, and the picker reports that failure as
    // the same cancel a Back produces.
    expect(functionBody(providerSource, 'servedDocument')).toContain(
      'return file.takeIf { mirrorFile(it.session.id, it.entry).isFile }'
    );

    const childBody = functionBody(providerSource, 'queryChildDocuments');
    const listing =
      /for \(file in session\.files\) \{([\s\S]*?)\n {4}\}/.exec(childBody)?.[1] ?? '';
    expect(listing).toContain('if (!mirrorFile(session.id, file).isFile)');
    expect(listing).toContain('continue');
    // The row is added after the check, so a skipped entry never reaches the
    // cursor.
    expect(listing.indexOf('.isFile')).toBeLessThan(listing.indexOf('fileRow('));

    // A stale id answers a missing document on every read entry point rather
    // than a row whose bytes are gone.
    expect(functionBody(providerSource, 'queryDocument')).toContain(
      'servedDocument(documentId, sessions)'
    );
    expect(functionBody(providerSource, 'getDocumentType')).toContain(
      'servedDocument(documentId, sessions)?.entry?.mime'
    );
    const openBody = functionBody(providerSource, 'openDocument');
    expect(openBody).toContain('servedDocument(documentId, readSessions())');
    expect(openBody).toContain('throw FileNotFoundException("No artifact file on disk for ');
    // The read still opens read-only.
    expect(openBody).toContain('ParcelFileDescriptor.MODE_READ_ONLY');
  });

  it('parses only manifest keys the fixture carries', () => {
    // The fixture keys are a subset of the schema's (the type annotations above
    // reject an extra key), so `version` through `size` below are the manifest's
    // keys and nothing else.
    const fixtureKeys = new Set([
      ...Object.keys(MIRROR_MANIFEST),
      ...Object.keys(MIRROR_MANIFEST_SESSION),
      ...Object.keys(MIRROR_MANIFEST_FILE),
    ]);
    expect(Object.keys(ARTIFACT_MIRROR_CONTRACT.manifestKeys).sort()).toEqual(
      [...fixtureKeys].sort()
    );
    expect(androidBuildGradle).toContain('manifestKeys.collect');
    expect(androidBuildGradle).toContain(
      "buildConfigField 'String', entry.field, JsonOutput.toJson(entry.value)"
    );
    for (const key of PARSED_MANIFEST_KEYS) {
      const field = manifestKeyField(key);
      expect(ARTIFACT_MIRROR_CONTRACT.manifestKeys[key]).toBe(key);
      expect(fixtureKeys.has(key)).toBe(true);
      expect(providerSource).toContain(`BuildConfig.${field}`);
      expect(providerSource).not.toContain(`"${key}"`);
    }
    expect(ARTIFACT_MIRROR_CONTRACT.manifestKeys.updatedAt).toBe('updatedAt');
  });

  it('carries a session with no artifacts as an empty file list', () => {
    // The provider appends every session whatever its `files` array holds, so
    // an empty list is an empty folder and never a dropped session row. The
    // fixture's `files` key is checked against this source in the test above.
    expect(providerSource).toContain(
      'val rawFiles = rawSession.optJSONArray(BuildConfig.ARTIFACT_MIRROR_KEY_FILES)'
    );
    expect(providerSource).toContain('sessions.add(ManifestSession(sessionId, title, files))');
  });
});

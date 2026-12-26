/* eslint-disable max-lines -- the extension, the target plugin and the app module are one contract read from three sources */
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { createRequire } from 'node:module';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { join } from 'node:path';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';
// eslint-disable-next-line import/no-nodejs-modules -- runs the CommonJS config plugin with prebuild seams in node
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

// Contract guard for the iOS File Provider extension.
//
// Prebuild, the extension target and the Files-app walkthrough all need Xcode,
// which no host in this workflow has, so the facts the Files app depends on are
// asserted here instead: the non-UI File Provider extension point, the
// principal class, the shared app group, the target name and extension bundle
// identifier the plugin declares, and the read-only contract the extension
// implements. A rename or a plist edit fails here instead of in a device
// walkthrough.
//
// The three files agree on one contract and must be changed together:
// `targets/ArtifactsFileProvider/` (the extension), `plugins/withArtifactFileProvider.js`
// (its Xcode target, Pods integration and EAS entry) and
// `modules/artifacts-provider/ios/` (the app-side domain registration).

const APP_BUNDLE_IDENTIFIER = 'com.kilocode.kiloapp';
const TARGET_NAME = 'ArtifactsFileProvider';
const EXTENSION_BUNDLE_IDENTIFIER = `${APP_BUNDLE_IDENTIFIER}.${TARGET_NAME}`;
const EXTENSION_POINT_IDENTIFIER = 'com.apple.fileprovider-nonui';
const PRINCIPAL_CLASS = `$(PRODUCT_MODULE_NAME).${TARGET_NAME}Extension`;
const PROVIDER_MODULE_NAME = 'ArtifactsProviderModule';
const PROVIDER_MODULE_JS_NAME = 'ArtifactsProvider';
// The domain identifier the app process registers (`ArtifactsProviderModule.swift`).
const FILE_PROVIDER_DOMAIN_IDENTIFIER = 'com.kilocode.kiloapp.artifacts';
const EXPECTED_APP_GROUP_IDENTIFIER = 'group.com.kilocode.kiloapp';
const EXPECTED_TESTING_MODE_ENTITLEMENT = 'com.apple.developer.fileprovider.testing-mode';
const EXPECTED_TESTING_INFO_PLIST_KEY = 'KiloArtifactsFileProviderTesting';
// Read-only: no write, delete or rename capability, and no write entry point.
const REFUSED_ENTRY_POINTS = ['createItem(', 'modifyItem(', 'deleteItem('];
const WRITE_CAPABILITIES = ['allowsWriting', 'allowsDeleting', 'allowsRenaming'];
// The helpers expo-widgets' `ExpoWidgetsTarget` is composed from; the plugin
// composes its target the same way instead of writing pbxproj by hand.
const XCODE_HELPERS = [
  'addBuildPhases',
  'addPbxGroup',
  'addProductFile',
  'addTargetDependency',
  'addToPbxNativeTargetSection',
  'addToPbxProjectSection',
  'addXCConfigurationList',
];

/** Read one repo file, given its path relative to `apps/mobile/`. */
const readMobileFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url)), 'utf8');

const IOS_APP_CONTRACT: {
  appGroupIdentifier: string;
  fileProviderTestingModeEntitlement: string;
  fileProviderTestingInfoPlistKey: string;
} = JSON.parse(readMobileFile('plugins/ios-app-contract.json'));
const APP_GROUP_IDENTIFIER = IOS_APP_CONTRACT.appGroupIdentifier;
const FILE_PROVIDER_TESTING_MODE_ENTITLEMENT = IOS_APP_CONTRACT.fileProviderTestingModeEntitlement;
const FILE_PROVIDER_TESTING_INFO_PLIST_KEY = IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey;
const infoPlist = readMobileFile(`targets/${TARGET_NAME}/Info.plist`);
const entitlements = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}.entitlements`);
const extensionSource = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}Extension.swift`);
const pluginSource = readMobileFile('plugins/withArtifactFileProvider.js');
const appConfigSource = readMobileFile('app.config.ts');
const homeWidgetRefreshPluginSource = readMobileFile('plugins/withHomeWidgetRefresh.js');
const notificationFocusFilterPluginSource = readMobileFile(
  'plugins/withNotificationFocusFilter.js'
);
const assertExpoConfigSource = readMobileFile('scripts/assert-expo-config.mjs');
const plist = (
  createRequire(import.meta.url)('@expo/plist') as {
    default: {
      parse(value: string): Record<string, unknown>;
      build(value: Record<string, unknown>): string;
    };
  }
).default;
const providerModuleSource = readMobileFile(
  'modules/artifacts-provider/ios/ArtifactsProviderModule.swift'
);
const providerBridgeSource = readMobileFile('src/lib/artifacts/artifact-provider-native.ts');
const mirrorPathsSource = readMobileFile('src/lib/artifacts/artifact-mirror-paths.ts');
const mirrorSource = readMobileFile('src/lib/artifacts/artifact-mirror.ts');
const manifestWriterSource = readMobileFile('src/lib/artifacts/artifact-mirror-manifest.ts');
const crawlSource = readMobileFile('src/lib/artifacts/artifact-crawl.ts');
const moduleConfig: {
  platforms: string[];
  apple: { modules: string[] };
  android: { modules: string[] };
} = JSON.parse(readMobileFile('modules/artifacts-provider/expo-module.config.json'));

describe('artifacts File Provider extension contract', () => {
  it('declares the non-UI File Provider extension point', () => {
    expect(infoPlist).toContain('<key>NSExtensionPointIdentifier</key>');
    expect(infoPlist).toContain(`<string>${EXTENSION_POINT_IDENTIFIER}</string>`);
  });

  it('names the principal class the extension source declares', () => {
    expect(infoPlist).toContain('<key>NSExtensionPrincipalClass</key>');
    expect(infoPlist).toContain(`<string>${PRINCIPAL_CLASS}</string>`);
    // `NSFileProviderExtension` is deprecated; the replicated extension is the
    // shape iOS drives for a non-UI provider.
    expect(extensionSource).toContain(
      `final class ${TARGET_NAME}Extension: NSObject, NSFileProviderReplicatedExtension`
    );
  });

  it('shares the app group the app already carries and the mirror is written into', () => {
    expect(entitlements).toContain('<key>com.apple.security.application-groups</key>');
    expect(entitlements).toContain(`<string>${APP_GROUP_IDENTIFIER}</string>`);
    // The app group is a three-way contract: the entitlement above, the JS
    // mirror's container lookup and the extension's own Info.plist reader.
    expect(mirrorPathsSource).toContain(
      'ARTIFACT_APP_GROUP_ID = IOS_APP_CONTRACT.appGroupIdentifier'
    );
    expect(extensionSource).toContain('NSExtensionFileProviderDocumentGroup');
    expect(extensionSource).toContain('Bundle.main.infoDictionary?["NSExtension"]');
    expect(extensionSource).not.toContain(APP_GROUP_IDENTIFIER);
    // The prebuild plugin generates the extension's Info.plist document group
    // from the same contract instead of carrying a second literal.
    expect(pluginSource).toContain('NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER');
  });

  it('withholds the mirror behind Biometric App Lock', () => {
    // The extension process has no JS running, so it reads the app lock terms
    // from the shared app group defaults before touching the cache or disk.
    expect(extensionSource).toContain('enum ArtifactLockState {');
    expect(extensionSource).toContain('static func isWithheld(now: Date = Date()) -> Bool {');
    const guardIndex = manifestWithStampBody.indexOf('ArtifactLockState.isWithheld()');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(manifestWithStampBody.indexOf('Self.manifestURL()'));
    expect(guardIndex).toBeLessThan(manifestWithStampBody.indexOf('cachedStamp == stamp'));
    expect(manifestWithStampBody).toMatch(
      /if ArtifactLockState\.isWithheld\(\) \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil[\s\S]*?return nil/
    );

    const lockStateBody = swiftFunctionBody('static func isWithheld(now: Date = Date()) -> Bool {');
    // Fail closed: no shared suite or no settled switch withholds the mirror.
    expect(lockStateBody).toContain('let appGroupIdentifier = ArtifactMirror.appGroupIdentifier');
    expect(lockStateBody).toContain('let defaults = UserDefaults(suiteName: appGroupIdentifier)');
    expect(lockStateBody).toMatch(
      /guard[\s\S]*?let appGroupIdentifier = ArtifactMirror\.appGroupIdentifier[\s\S]*?UserDefaults\(suiteName: appGroupIdentifier\)[\s\S]*?return true/
    );
    expect(lockStateBody).toContain('guard defaults.object(forKey: lockEnabledKey) != nil else {');
    expect(lockStateBody).toMatch(
      /guard defaults\.object\(forKey: lockEnabledKey\) != nil else \{[\s\S]*?return true/
    );
    expect(lockStateBody).toContain('guard defaults.bool(forKey: lockEnabledKey) else {');
    expect(lockStateBody).toContain('guard defaults.bool(forKey: visibleKey) else {');
    expect(lockStateBody).toContain('if defaults.object(forKey: backgroundedAtMsKey) != nil {');
    expect(lockStateBody).toContain('return elapsed < 0 || elapsed >= intervalMs');

    // The app module and the extension agree on the shared suite and keys.
    expect(providerModuleSource).toContain('forInfoDictionaryKey: "KiloAppGroupIdentifier"');
    expect(providerModuleSource).not.toContain(`"${APP_GROUP_IDENTIFIER}"`);
    const sharedKeys = [
      'artifactsLockEnabled',
      'artifactsLockIntervalMs',
      'artifactsBackgroundedAtMs',
      'artifactsVisible',
    ];
    for (const key of sharedKeys) {
      expect(extensionSource).toContain(`"${key}"`);
      expect(providerModuleSource).toContain(`"${key}"`);
    }
  });

  it('requires a foreground app process for persisted visibility', () => {
    // Foreground visibility is published with an exclusive lock on a shared
    // file; the system releases the lock when the app process ends, so the
    // extension can detect a stale visible flag after a crash or force quit.
    // The lock is released on backgrounding so suspension never holds it, and
    // the extension probes with a shared lock so concurrent probes do not
    // exclude each other.
    expect(extensionSource).toContain('import Darwin');
    expect(extensionSource).toContain(
      'static let visibleLockFileName = "artifacts-provider-visible.lock"'
    );

    const lockStateBody = swiftFunctionBody('static func isWithheld(now: Date = Date()) -> Bool {');
    const holderCall = lockStateBody.indexOf('return !isVisibleLockHeld()');
    expect(holderCall).toBeGreaterThan(-1);
    expect(holderCall).toBeGreaterThan(
      lockStateBody.indexOf('if defaults.object(forKey: backgroundedAtMsKey) != nil {')
    );

    const holderBody = swiftFunctionBody('private static func isVisibleLockHeld() -> Bool {');
    expect(holderBody).toContain('let appGroupIdentifier = ArtifactMirror.appGroupIdentifier');
    expect(holderBody).toContain('forSecurityApplicationGroupIdentifier: appGroupIdentifier');
    expect(holderBody).toContain('appendingPathComponent(visibleLockFileName, isDirectory: false)');
    expect(holderBody).toContain('open(url.path, O_RDONLY)');
    expect(holderBody).toMatch(/guard descriptor >= 0 else \{[\s\S]*?return false/u);
    // Shared probe: concurrent probes succeed together, so only the app's
    // exclusive hold reports the lock as held.
    expect(holderBody).toContain('flock(descriptor, LOCK_SH | LOCK_NB) == 0');
    expect(holderBody).toMatch(
      /flock\(descriptor, LOCK_SH \| LOCK_NB\) == 0 \{[\s\S]*?return false/u
    );
    expect(holderBody).toContain('errno == EWOULDBLOCK');

    // The app module acquires the same shared lock before publishing foreground
    // visibility and releases it when backgrounding, visibility ends, or the
    // module is torn down.
    expect(providerModuleSource).toContain('import Darwin');
    expect(providerModuleSource).toContain(
      'private static let visibleLockFileName = "artifacts-provider-visible.lock"'
    );
    expect(providerModuleSource).toContain('private var visibleLockDescriptor: Int32 = -1');
    expect(providerModuleSource).toContain(
      'forSecurityApplicationGroupIdentifier: appGroupIdentifier'
    );

    const holdBody = providerModuleBody('private func holdVisibleLockLocked() {');
    expect(holdBody).toContain('open(url.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)');
    expect(holdBody).toContain('flock(descriptor, LOCK_EX | LOCK_NB) == 0');
    // Retry briefly against an in-flight shared probe.
    expect(holdBody).toContain('usleep(2_000)');
    expect(holdBody).toContain('visibleLockDescriptor = descriptor');
    expect(holdBody).toMatch(/close\(descriptor\)\s*$/u);

    const releaseBody = providerModuleBody('private func releaseVisibleLockLocked() {');
    expect(releaseBody).toContain('flock(visibleLockDescriptor, LOCK_UN)');
    expect(releaseBody).toContain('close(visibleLockDescriptor)');
    expect(releaseBody).toContain('visibleLockDescriptor = -1');

    const visibleBody = providerModuleBody('private func setVisible(_ visible: Bool) {');
    expect(visibleBody).toMatch(/if visible && foreground \{[\s\S]*?holdVisibleLockLocked\(\)/u);
    expect(visibleBody.indexOf('holdVisibleLockLocked()')).toBeGreaterThan(-1);
    expect(visibleBody.indexOf('holdVisibleLockLocked()')).toBeLessThan(
      visibleBody.indexOf('defaults.set(visible, forKey: Self.visibleKey)')
    );
    expect(visibleBody.indexOf('defaults.set(visible, forKey: Self.visibleKey)')).toBeLessThan(
      visibleBody.indexOf('releaseVisibleLockLocked()')
    );

    const terminateBody = providerModuleBody('private func resetVisible() {');
    expect(terminateBody).toContain('writeVisibleLocked(false)');
    expect(terminateBody).toContain('releaseVisibleLockLocked()');

    const destroyBody = providerModuleBody('OnDestroy {');
    expect(destroyBody).toContain('self.resetVisible()');

    // Backgrounding records the grace window before releasing the lock, so
    // suspension does not keep a shared-container lock held.
    const backgroundBody = providerModuleBody('private func recordBackgrounded() {');
    expect(
      backgroundBody.indexOf('defaults.set(Self.nowMs(), forKey: Self.backgroundedAtMsKey)')
    ).toBeGreaterThan(-1);
    expect(backgroundBody.indexOf('releaseVisibleLockLocked()')).toBeGreaterThan(
      backgroundBody.indexOf('defaults.set(Self.nowMs(), forKey: Self.backgroundedAtMsKey)')
    );

    // Foreground return takes the lock before clearing the window.
    const foregroundBody = providerModuleBody('private func onForeground() {');
    expect(foregroundBody.indexOf('holdVisibleLockLocked()')).toBeGreaterThan(-1);
    expect(foregroundBody.indexOf('holdVisibleLockLocked()')).toBeLessThan(
      foregroundBody.indexOf('defaults.removeObject(forKey: Self.backgroundedAtMsKey)')
    );
    expect(foregroundBody).toMatch(
      /else \{[\s\S]*?defaults\.set\(false, forKey: Self\.visibleKey\)[\s\S]*?releaseVisibleLockLocked\(\)/u
    );
  });

  it('reads the mirror layout and manifest file the JS mirror writes', () => {
    expect(mirrorSource).toContain(`ARTIFACT_MIRROR_MANIFEST_FILE_NAME = 'manifest.json'`);
    expect(mirrorSource).toContain(`ARTIFACT_MIRROR_SESSIONS_DIR_NAME = 'sessions'`);
    expect(mirrorPathsSource).toContain(`ARTIFACT_MIRROR_DIR_NAME = 'artifacts'`);
    expect(extensionSource).toContain('manifestFileName = "manifest.json"');
    expect(extensionSource).toContain('sessionsDirectoryName = "sessions"');
    expect(extensionSource).toContain('directoryName = "artifacts"');
    // `containerURL(forSecurityApplicationGroupIdentifier:)` is the only way an
    // extension process reaches the app group container.
    expect(extensionSource).toContain('forSecurityApplicationGroupIdentifier: appGroupIdentifier');
  });

  it('reports sessions as folders and their files as items', () => {
    expect(extensionSource).toContain('contentType: .folder');
    expect(extensionSource).toContain('filename: session.title');
    // The file item's filename is the session-resolved safe name, never the
    // raw manifest name (see the filename resolution test below).
    expect(extensionSource).toContain('filename: filenames.ordered[index],');
    expect(extensionSource).toContain('contentType: UTType(mimeType: file.mime) ?? .data');
  });

  it('resolves every file item filename to one safe unique component', () => {
    // The manifest's names are sanitized and deduplicated in the manifest
    // writer, but a stale or older index can still carry a name with a path
    // separator, a `..` component or a NUL, so the extension applies the same
    // contract itself before a name becomes a filename or a staging path
    // component.
    expect(extensionSource).toContain('enum ArtifactFileName {');
    expect(extensionSource).toContain(
      'static func sanitize(id: String, name: String, mime: String) -> String'
    );
    expect(extensionSource).toContain(
      'static func unique(_ name: String, taken: inout Set<String>) -> String'
    );
    expect(extensionSource).toContain('static let maxBytes = 200');
    // Enumeration resolves every entry through the mirror's cached per-session
    // resolver, which sanitizes and deduplicates in the manifest's own order,
    // so the first duplicate keeps its name and a later one takes a counter
    // suffix, and per-item lookups share that one pass.
    const computeFilenamesBody = swiftFunctionBody('private static func computeResolvedFilenames(');
    expect(computeFilenamesBody).toContain('ArtifactFileName.sanitize(');
    expect(computeFilenamesBody).toContain('ArtifactFileName.unique(');
    expect(itemsBody).toContain('resolvedFilenames(');
    expect(itemsBody).toContain('for: snapshot.session,');
    expect(itemsBody).toContain('stamp: snapshot.stamp');
    expect(itemsBody).not.toContain('ArtifactFileName.sanitize(');
    expect(itemsBody).not.toContain('ArtifactFileName.unique(');
    // The stage path holds the invariant at the boundary: the component it
    // appends to the per-fetch UUID directory is sanitized again as a
    // last-resort fallback, so an unsafe name can never reach the path API.
    expect(extensionSource).toContain('let stagedName = ArtifactPath.isSafeComponent(filename)');
  });

  it('drops the same code points as the manifest writer', () => {
    // Two sanitizers read one contract: the writer decides what a manifest
    // name may contain, and the extension applies the same strip to an index
    // an older build wrote. A stale index must not paint a name the writer
    // would refuse, so the two predicates have to hold the same set — and the
    // extension's own predicate asserts nothing about its numbers (the shape
    // test above pins only its signature), so this reads both sides.
    const writerPredicate = /function isUnnameableCodePoint[\s\S]*?\n\}/u
      .exec(manifestWriterSource)?.[0]
      // The predicate may document a range inline, as the extension's own copy
      // does; a comment's words are not constant names.
      ?.replaceAll(/\/\/.*$/gmu, '');
    const swiftPredicate = extensionSource
      .slice(
        extensionSource.indexOf('private static func isUnnameableScalar'),
        extensionSource.indexOf('private static func splitExtension')
      )
      .replaceAll(/\/\/.*$/gmu, '');
    expect(swiftPredicate).toContain('isUnnameableScalar');
    if (writerPredicate === undefined) {
      throw new Error('the manifest writer has no isUnnameableCodePoint predicate');
    }
    // The type name carries its own digits; read only the body's comparison
    // values, never the signature.
    const swiftValues = [
      ...new Set(
        [...swiftPredicate.slice(swiftPredicate.indexOf('{')).matchAll(/\d+/gu)].map(m => m[0])
      ),
    ];
    // The writer names its bounds through constants; resolve every constant
    // the predicate references, so a range added there under a new name is a
    // value the Swift side must also carry.
    const writerValues = [
      ...new Set([...writerPredicate.matchAll(/\b([A-Z][A-Z0-9_]+)\b/gu)].map(m => m[1])),
    ].map(name => {
      const value = new RegExp(String.raw`const ${name} = (\d+);`, 'u').exec(
        manifestWriterSource
      )?.[1];
      if (value === undefined) {
        throw new Error(`${name} is not a plain decimal constant in the manifest writer`);
      }
      return value;
    });
    // A predicate that reads no constant would compare two empty sets.
    expect(writerValues.length).toBeGreaterThan(0);
    expect(new Set(swiftValues)).toEqual(new Set(writerValues));
    // The joiners shape an RTL name's letters, so both sides keep them.
    expect(swiftPredicate).not.toMatch(/\b(?:8204|8205)\b/u);
    expect(writerPredicate).not.toMatch(/\b(?:8204|8205)\b/u);
    // And the strip must consult the predicate, so the constants above cannot
    // go dead while `sanitizeArtifactName` keeps copying every code point.
    expect(manifestWriterSource).toContain('if (!isUnnameableCodePoint(codePoint)) {');
  });

  it('exposes an item version and honours the requested version', () => {
    // The version is the mirror file's own size and modification date, which
    // the wholesale rewrite changes on every rewrite. It is exposed as the
    // `NSFileProviderItemVersion` the framework compares — `contentVersion`
    // is `Data`, a String-typed property is never read by the system, and the
    // protocol requirement is non-optional, so folders carry the zero version.
    expect(extensionSource).toContain('let contentModificationDate: Date?');
    expect(extensionSource).toContain('let version: NSFileProviderItemVersion');
    expect(extensionSource).toContain(
      'static func contentVersion(size: Int, modified: Date?) -> NSFileProviderItemVersion {'
    );
    expect(extensionSource).toContain(
      'NSFileProviderItemVersion(contentVersion: content, metadataVersion: content)'
    );
    // A non-nil request whose pinned content version differs from the
    // current one fails instead of returning bytes that do not match it.
    // The Swift enum case is macOS-only, so the extension builds the error
    // from the domain and the code the case stands for.
    expect(extensionSource).toContain('NSFileProviderErrorDomain');
    expect(extensionSource).toContain('-2009');
    expect(extensionSource).not.toContain('.versionNoLongerAvailable)');
    expect(fetchContentsBody).toContain(
      'requestedVersion.contentVersion != item.itemVersion.contentVersion'
    );
  });

  it('registers the domain with the dev-only testing mode', () => {
    // A fresh file-provider domain is disabled until the user enables it; the
    // dev-only testing-mode entitlement plus `testingModes = [.alwaysEnabled]`
    // skips that step so the Files app opens the location on development
    // builds. Apple does not grant the capability on distribution profiles,
    // so the committed extension entitlements stay production-safe and the
    // prebuild plugin adds the capability only for non-production builds, from
    // the shared contract. The Swift mode reads the Info.plist key the app
    // config bakes under the same gate (`#if DEBUG` would not fire: EAS builds
    // non-production profiles with the Release configuration).
    expect(entitlements).not.toContain(FILE_PROVIDER_TESTING_MODE_ENTITLEMENT);
    expect(pluginSource).toContain("require('./ios-app-contract.json')");
    expect(pluginSource).toContain('IOS_APP_CONTRACT.fileProviderTestingModeEntitlement');
    expect(pluginSource).toContain('IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey');
    expect(pluginSource).toContain("process.env.EAS_BUILD_PROFILE === 'production'");
    expect(pluginSource).not.toContain(
      String.raw`com\.apple\.developer\.fileprovider\.testing-mode`
    );
    expect(providerModuleSource).toContain('domain.testingModes = [.alwaysEnabled]');
    expect(providerModuleSource).toContain('KiloArtifactsFileProviderTesting');
    expect(appConfigSource).toContain('IOS_APP_CONTRACT.fileProviderTestingModeEntitlement');
    expect(appConfigSource).toContain('IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey');
    expect(appConfigSource).not.toContain("'com.apple.developer.fileprovider.testing-mode': true");
    expect(appConfigSource).not.toContain('KiloArtifactsFileProviderTesting: true');
  });

  it('keeps the app-group contract in one shared build-time file', () => {
    expect(IOS_APP_CONTRACT).toEqual({
      appGroupIdentifier: EXPECTED_APP_GROUP_IDENTIFIER,
      fileProviderTestingModeEntitlement: EXPECTED_TESTING_MODE_ENTITLEMENT,
      fileProviderTestingInfoPlistKey: EXPECTED_TESTING_INFO_PLIST_KEY,
    });
    expect(APP_GROUP_IDENTIFIER).toBe(EXPECTED_APP_GROUP_IDENTIFIER);
    expect(FILE_PROVIDER_TESTING_MODE_ENTITLEMENT).toBe(EXPECTED_TESTING_MODE_ENTITLEMENT);
    expect(FILE_PROVIDER_TESTING_INFO_PLIST_KEY).toBe(EXPECTED_TESTING_INFO_PLIST_KEY);

    for (const source of [
      appConfigSource,
      pluginSource,
      homeWidgetRefreshPluginSource,
      notificationFocusFilterPluginSource,
      assertExpoConfigSource,
    ]) {
      expect(source).toContain('ios-app-contract.json');
    }
    expect(appConfigSource).toContain('IOS_APP_CONTRACT.appGroupIdentifier');
    expect(homeWidgetRefreshPluginSource).toContain('GROUP = IOS_APP_CONTRACT.appGroupIdentifier');
    expect(notificationFocusFilterPluginSource).toContain(
      'DEFAULT_APP_GROUP_IDENTIFIER = IOS_APP_CONTRACT.appGroupIdentifier'
    );
    expect(assertExpoConfigSource).toContain('IOS_APP_CONTRACT.fileProviderTestingModeEntitlement');
    expect(assertExpoConfigSource).toContain('IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey');
  });

  it('shows the session label the mirror sanitizes into one path component', () => {
    // The extension takes the manifest label as written. That is only a valid
    // `NSFileProviderItem.filename` because the mirror sanitizes the session
    // title (free text: nullable, unbounded, may carry a path separator) before
    // it lands in the manifest, which is also the label Android shows.
    expect(manifestWriterSource).toContain('export function safeArtifactSessionName');
    // The crawl gates the raw title through `sessionDisplayTitle` first, so a
    // row still carrying the backend placeholder reaches the sanitizer as a
    // missing title and falls back to `Session <id>` rather than the machine
    // string the app never paints.
    expect(crawlSource).toContain('title: safeArtifactSessionName({');
    expect(crawlSource).toContain('title: sessionDisplayTitle(session.title) ?? null,');
  });

  it('returns the mirrored file through the app group container', () => {
    expect(extensionSource).toContain('func fetchContents(');
    expect(extensionSource).toContain(
      'try FileManager.default.copyItem(at: source, to: destination)'
    );
  });

  it('stages every fetch under one temporary root and reaps what the system leaves', () => {
    // The system takes ownership of the URL `fetchContents` hands it — it may
    // move or delete it — so the mirrored bytes are copied out first. A staged
    // copy nothing reclaims would leak up to the per-file cap on every open, so
    // each fetch reaps the copies the system has long since taken, and
    // teardown removes the root outright.
    expect(extensionSource).toContain(
      'private static func stage(source: URL, filename: String) throws -> URL'
    );
    expect(extensionSource).toContain(
      '.appendingPathComponent("ArtifactsFileProvider", isDirectory: true)'
    );
    expect(extensionSource).toContain('reapStagedCopies(in: root)');
    expect(extensionSource).toContain('try? manager.removeItem(at: entry)');
    expect(extensionSource).toContain('try? FileManager.default.removeItem(at: Self.stagingRoot)');
  });

  it('expires the sync anchor so the system discards it and re-enumerates', () => {
    // `pageExpired` only expires an enumeration page; the anchor is what tells
    // the system to throw its anchor away and enumerate the container afresh,
    // which is what the app's `signalEnumerator(for: .rootContainer)` asks for.
    expect(extensionSource).toContain('NSFileProviderError(.syncAnchorExpired)');
    expect(extensionSource).not.toContain('NSFileProviderError(.pageExpired)');
  });

  it('shows an empty container as an empty enumeration', () => {
    // A missing manifest reads as absent and a container with no entries
    // enumerates an empty list, so an empty session is an empty folder in the
    // Files app, never an error.
    expect(extensionSource).toContain('observer.didEnumerate(mirror.items(in: container))');
    expect(extensionSource).toContain('observer.finishEnumerating(upTo: nil)');
    expect(extensionSource).toContain('case .file, .unknown:');
    expect(extensionSource).toContain('return []');
  });

  it('refuses every write-back entry point', () => {
    for (const entryPoint of REFUSED_ENTRY_POINTS) {
      expect(extensionSource).toContain(`func ${entryPoint}`);
    }
    // Foundation's `fileWriteNoPermission`, which every SDK this target builds
    // against declares: there is no write to permit, and the capabilities below
    // keep the system from asking at all.
    expect(extensionSource).toContain('CocoaError(.fileWriteNoPermission)');
    expect(extensionSource).not.toContain('NSFileProviderError(.notPermitted)');
  });

  it('declares no write capability', () => {
    // A file is readable; the root and a session folder are readable and
    // enumerable, which is what lets iOS open a session in the Files app.
    expect(extensionSource).toContain(
      'isDirectory ? [.allowsReading, .allowsContentEnumerating] : [.allowsReading]'
    );
    for (const capability of WRITE_CAPABILITIES) {
      expect(extensionSource).not.toContain(capability);
    }
  });
});

describe('artifacts File Provider target plugin contract', () => {
  const targetName = /const TARGET_NAME = '([^']+)'/.exec(pluginSource)?.[1];
  const bundleIdentifier = /const BUNDLE_IDENTIFIER = '([^']+)'/.exec(pluginSource)?.[1];
  const appGroupIdentifier = IOS_APP_CONTRACT.appGroupIdentifier;

  type FileProviderPluginConfig = {
    modRequest?: { platformProjectRoot: string; projectRoot: string };
    modResults?: Record<string, unknown>;
    extra?: {
      eas?: {
        build?: {
          experimental?: {
            ios?: {
              appExtensions?: {
                targetName: string;
                bundleIdentifier: string;
                entitlements: Record<string, unknown>;
              }[];
            };
          };
        };
      };
    };
  };

  async function applyFileProviderPlugin(profile: 'production' | 'development') {
    const sourceDirectory = '/mobile/targets/ArtifactsFileProvider';
    const targetDirectory = '/project/ios/ArtifactsFileProvider';
    const files = new Map<string, string>([
      [`${sourceDirectory}/ArtifactsFileProvider.entitlements`, entitlements],
      [`${sourceDirectory}/Info.plist`, infoPlist],
      [`${sourceDirectory}/ArtifactsFileProviderExtension.swift`, ''],
    ]);
    const fakeFs = {
      readdirSync: (directory: string) => {
        if (directory !== sourceDirectory) {
          throw new Error(`unexpected readdirSync(${directory})`);
        }
        return [...files.keys()]
          .filter(file => file.startsWith(`${sourceDirectory}/`))
          .map(file => file.slice(sourceDirectory.length + 1))
          .sort();
      },
      mkdirSync: () => undefined,
      copyFileSync: (source: string, destination: string) => {
        const contents = files.get(source);
        if (contents === undefined) {
          throw new Error(`missing source ${source}`);
        }
        files.set(destination, contents);
      },
      readFileSync: (file: string) => {
        const contents = files.get(file);
        if (contents === undefined) {
          throw new Error(`missing file ${file}`);
        }
        return contents;
      },
      writeFileSync: (file: string, contents: string) => {
        files.set(file, contents);
      },
    };
    const dangerousMods: ((config: FileProviderPluginConfig) => Promise<unknown> | unknown)[] = [];
    const config: FileProviderPluginConfig = {
      modResults: {},
      extra: { eas: { build: { experimental: { ios: { appExtensions: [] } } } } },
    };
    const pluginModule = {
      exports: (input: FileProviderPluginConfig) => input,
    };
    runInNewContext(pluginSource, {
      __dirname: '/mobile/plugins',
      module: pluginModule,
      process: { env: profile === 'production' ? { EAS_BUILD_PROFILE: 'production' } : {} },
      require: (id: string) => {
        if (id === 'fs') {
          return fakeFs;
        }
        if (id === 'path') {
          return { join: (...parts: string[]) => join(...parts) };
        }
        if (id === '@expo/plist') {
          return { default: plist };
        }
        if (id === './ios-app-contract.json') {
          return IOS_APP_CONTRACT;
        }
        if (id === 'expo/config-plugins') {
          return {
            withDangerousMod: (input: unknown, [, mod]: [string, (value: unknown) => unknown]) => {
              dangerousMods.push(mod as (value: FileProviderPluginConfig) => unknown);
              return input;
            },
            withXcodeProject: (input: unknown) => input,
          };
        }
        return {};
      },
    });
    const result = pluginModule.exports(config);
    const sourceMod = dangerousMods[0];
    if (sourceMod === undefined) {
      throw new Error('plugin registered no source-file mod');
    }
    await sourceMod({
      ...result,
      modRequest: { platformProjectRoot: '/project/ios', projectRoot: '/project' },
    });
    const writtenEntitlements = files.get(
      join(targetDirectory, 'ArtifactsFileProvider.entitlements')
    );
    if (writtenEntitlements === undefined) {
      throw new Error('plugin wrote no entitlements');
    }
    const writtenInfo = files.get(join(targetDirectory, 'Info.plist'));
    if (writtenInfo === undefined) {
      throw new Error('plugin wrote no Info.plist');
    }
    return {
      entitlements: plist.parse(writtenEntitlements),
      info: plist.parse(writtenInfo),
      appExtensions: result.extra?.eas?.build?.experimental?.ios?.appExtensions ?? [],
    };
  }

  it('creates the target once across repeated non-clean prebuilds', () => {
    const targets = new Map<string, object>();
    const helpers = Object.fromEntries(XCODE_HELPERS.map(name => [name, vi.fn()]));
    helpers.addToPbxNativeTargetSection?.mockImplementation(
      (_project: object, options: { targetUuid: string; targetName: string }) => {
        const target = { uuid: options.targetUuid };
        targets.set(options.targetName, target);
        return target;
      }
    );
    const config = {
      modResults: {
        pbxTargetByName: (name: string) => targets.get(name),
        generateUuid: vi.fn(() => 'target-uuid'),
      },
    };
    type Config = typeof config;
    const pluginModule = { exports: (input: Config) => input };
    runInNewContext(pluginSource, {
      __dirname: '/mobile/plugins',
      module: pluginModule,
      // The plugin reads the build profile at module scope; the sandbox gets a
      // neutral `process` so the profile gate evaluates to non-production.
      process: { env: {} },
      require: (id: string) => {
        if (id === 'fs') {
          return { readdirSync: () => ['Info.plist', 'ArtifactsFileProviderExtension.swift'] };
        }
        if (id === 'path') {
          return { join: (...parts: string[]) => parts.join('/') };
        }
        if (id === '@expo/plist') {
          return { default: plist };
        }
        if (id === './ios-app-contract.json') {
          return IOS_APP_CONTRACT;
        }
        if (id === 'expo/config-plugins') {
          return {
            withDangerousMod: (input: Config) => input,
            withXcodeProject: (input: Config, mod: (value: Config) => Config) => mod(input),
          };
        }
        const name = id.split('/').at(-1);
        return name ? { [name]: helpers[name] } : {};
      },
    });

    const first = pluginModule.exports(config);
    for (const helper of Object.values(helpers)) {
      expect(helper).toHaveBeenCalledOnce();
    }
    pluginModule.exports(first);
    for (const helper of Object.values(helpers)) {
      expect(helper).toHaveBeenCalledOnce();
    }
    expect(config.modResults.generateUuid).toHaveBeenCalledOnce();
  });

  it('targets the extension the plist and the entitlements describe', () => {
    expect(targetName).toBe(TARGET_NAME);
    const appBundleIdentifier = /bundleIdentifier: '([^']+)'/.exec(appConfigSource)?.[1];
    expect(appBundleIdentifier).toBe(APP_BUNDLE_IDENTIFIER);
    // The extension bundle id is the app's plus the target name, which is what
    // EAS signs and what the product bundle identifier build setting holds.
    expect(bundleIdentifier).toBe(`${appBundleIdentifier}.${targetName}`);
    expect(bundleIdentifier).toBe(EXTENSION_BUNDLE_IDENTIFIER);
    expect(appGroupIdentifier).toBe(APP_GROUP_IDENTIFIER);
    expect(pluginSource).toContain(
      'const APP_GROUP_IDENTIFIER = IOS_APP_CONTRACT.appGroupIdentifier;'
    );
    expect(pluginSource).toContain('NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER');
    expect(infoPlist).not.toContain(`<string>${appGroupIdentifier}</string>`);
    expect(entitlements).toContain(`<string>${appGroupIdentifier}</string>`);
  });

  it('gates the File Provider testing mode on the production profile', async () => {
    const development = await applyFileProviderPlugin('development');
    expect(development.entitlements).toMatchObject({
      'com.apple.security.application-groups': [APP_GROUP_IDENTIFIER],
      [FILE_PROVIDER_TESTING_MODE_ENTITLEMENT]: true,
    });
    expect(development.info).toMatchObject({
      NSExtension: {
        NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER,
      },
    });
    expect(development.appExtensions).toEqual([
      expect.objectContaining({
        targetName: TARGET_NAME,
        bundleIdentifier: EXTENSION_BUNDLE_IDENTIFIER,
        entitlements: {
          'com.apple.security.application-groups': [APP_GROUP_IDENTIFIER],
          [FILE_PROVIDER_TESTING_MODE_ENTITLEMENT]: true,
        },
      }),
    ]);

    const production = await applyFileProviderPlugin('production');
    expect(production.entitlements).toMatchObject({
      'com.apple.security.application-groups': [APP_GROUP_IDENTIFIER],
    });
    expect(production.entitlements).not.toHaveProperty(FILE_PROVIDER_TESTING_MODE_ENTITLEMENT);
    expect(production.info).toMatchObject({
      NSExtension: {
        NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER,
      },
    });
    expect(production.info).not.toHaveProperty(FILE_PROVIDER_TESTING_INFO_PLIST_KEY);
    expect(production.appExtensions).toEqual([
      expect.objectContaining({
        targetName: TARGET_NAME,
        bundleIdentifier: EXTENSION_BUNDLE_IDENTIFIER,
        entitlements: {
          'com.apple.security.application-groups': [APP_GROUP_IDENTIFIER],
        },
      }),
    ]);
    expect(production.appExtensions[0]?.entitlements).not.toHaveProperty(
      FILE_PROVIDER_TESTING_MODE_ENTITLEMENT
    );
  });

  it('copies the committed extension sources into the Xcode project', () => {
    expect(pluginSource).toContain(
      `const SOURCE_DIRECTORY = path.join(__dirname, '..', 'targets', TARGET_NAME);`
    );
    expect(pluginSource).toContain('copyFileSync');
    expect(pluginSource).toContain('withDangerousMod');
  });

  it('composes the target from the helpers expo-widgets uses', () => {
    for (const helper of XCODE_HELPERS) {
      expect(pluginSource).toContain(`expo-widgets/plugin/build/ios/xcode/${helper}`);
    }
    expect(pluginSource).toContain('withXcodeProject');
    expect(pluginSource).toContain('Embed Foundation Extensions');
  });

  it('links the extension target in the Podfile', () => {
    // The Podfile entry is a template literal in the plugin, so the placeholder
    // is assembled here instead of sitting in a plain string.
    expect(pluginSource).toContain(['target "', '$', '{TARGET_NAME}" do'].join(''));
  });

  it('carries the extension and its app group into the EAS app extensions', () => {
    expect(pluginSource).toContain('eas');
    expect(pluginSource).toContain('appExtensions');
    expect(pluginSource).toContain(
      "'com.apple.security.application-groups': [APP_GROUP_IDENTIFIER]"
    );
    expect(pluginSource).toContain('bundleIdentifier: BUNDLE_IDENTIFIER');
  });

  it('adds no write capability to the target', () => {
    for (const capability of WRITE_CAPABILITIES) {
      expect(pluginSource).not.toContain(capability);
    }
    expect(appConfigSource).toContain("'./plugins/withArtifactFileProvider'");
  });
});

describe('artifacts provider iOS module contract', () => {
  it('registers the apple module the expo module config names', () => {
    expect(moduleConfig.platforms).toEqual(['apple', 'android']);
    expect(moduleConfig.apple.modules).toEqual([PROVIDER_MODULE_NAME]);
    expect(providerModuleSource).toContain(`public final class ${PROVIDER_MODULE_NAME}: Module`);
    expect(providerModuleSource).toContain(`Name("${PROVIDER_MODULE_JS_NAME}")`);
  });

  it('exposes exactly the entry points the JS bridge calls', () => {
    expect(providerBridgeSource).toContain('registerArtifactsProviderDomain');
    expect(providerBridgeSource).toContain('notifyArtifactsChanged');
    expect(providerBridgeSource).toContain('setArtifactsProviderLock');
    expect(providerBridgeSource).toContain('setArtifactsProviderVisible');
    expect(providerModuleSource).toContain('Function("registerArtifactsProviderDomain")');
    expect(providerModuleSource).toContain('Function("notifyArtifactsChanged")');
    expect(providerModuleSource).toContain('Function("setArtifactsProviderLock")');
    expect(providerModuleSource).toContain('Function("setArtifactsProviderVisible")');
  });

  it('persists shared app lock terms and follows the iOS lifecycle', () => {
    expect(providerModuleSource).toContain('import UIKit');
    expect(providerModuleSource).toContain('UIApplication.didEnterBackgroundNotification');
    expect(providerModuleSource).toContain('UIApplication.didBecomeActiveNotification');
    expect(providerModuleSource).toContain('UIApplication.willTerminateNotification');

    const createBody = providerModuleBody('OnCreate {');
    expect(createBody).toContain('self.foreground = true');
    expect(createBody).toContain('self.writeVisibleLocked(false)');

    const terminateBody = providerModuleBody('private func resetVisible() {');
    expect(terminateBody).toContain('writeVisibleLocked(false)');

    const lockBody = providerModuleBody(
      'private func setLock(enabled: Bool, intervalMs: Double) {'
    );
    expect(lockBody).toContain('defaults.set(enabled, forKey: Self.lockEnabledKey)');
    expect(lockBody).toContain('defaults.set(normalized, forKey: Self.lockIntervalMsKey)');
    expect(lockBody).toContain('defaults.set(Self.nowMs(), forKey: Self.backgroundedAtMsKey)');
    expect(lockBody).toContain('notifyArtifactsChanged()');
    // Enabling the lock while foreground must not clear an existing window.
    expect(lockBody).not.toMatch(
      /else \{\s*defaults\.removeObject\(forKey: Self\.backgroundedAtMsKey\)/
    );
    expect(lockBody.match(/removeObject\(forKey: Self\.backgroundedAtMsKey\)/g) ?? []).toHaveLength(
      1
    );

    const visibleBody = providerModuleBody('private func setVisible(_ visible: Bool) {');
    expect(visibleBody).toContain('defaults.set(visible, forKey: Self.visibleKey)');
    expect(visibleBody).toContain(
      'if visible && foreground && defaults.object(forKey: Self.backgroundedAtMsKey) != nil'
    );
    expect(visibleBody).toContain('notifyArtifactsChanged()');

    const backgroundBody = providerModuleBody('private func recordBackgrounded() {');
    expect(backgroundBody).toContain('foreground = false');
    // Re-backgrounding must keep the existing window so an expired lock does
    // not restart and reopen the mirror.
    expect(backgroundBody).toContain('defaults.object(forKey: Self.backgroundedAtMsKey) == nil');
    expect(backgroundBody).toMatch(
      /defaults\.object\(forKey: Self\.backgroundedAtMsKey\) == nil[\s\S]*?defaults\.set\(Self\.nowMs\(\), forKey: Self\.backgroundedAtMsKey\)/
    );
    expect(backgroundBody).not.toContain(
      'Self.sharedDefaults?.set(Self.nowMs(), forKey: Self.backgroundedAtMsKey)'
    );

    // Foreground return closes only an unexpired window; an expired window
    // stays hidden until the app reports unlocked visibility.
    const foregroundBody = providerModuleBody('private func onForeground() {');
    expect(foregroundBody).toContain('foreground = true');
    expect(foregroundBody).toContain('if !enabled || (elapsed >= 0 && elapsed < intervalMs) {');
    expect(foregroundBody).toMatch(
      /else \{[\s\S]*?defaults\.set\(false, forKey: Self\.visibleKey\)/
    );
    expect(foregroundBody).not.toContain('defaults.set(true, forKey: Self.visibleKey)');
  });

  it('registers the domain idempotently and signals the root after a sync', () => {
    expect(providerModuleSource).toContain(
      `domainIdentifier = "${FILE_PROVIDER_DOMAIN_IDENTIFIER}"`
    );
    // The location's name in the Files app, matching the extension's bundle.
    expect(providerModuleSource).toContain('domainDisplayName = "Kilo"');
    expect(infoPlist).toContain('<string>Kilo</string>');
    // Registration reads the registered domains first and skips the add when
    // this one is already there, so a cold start, a sign-in and a foreground
    // refresh can all call it without a duplicate-registration error.
    //
    // The File Provider domain list is `getDomainsWithCompletionHandler(_:)` —
    // the Swift name of `+getDomainsWithCompletionHandler:` in
    // `NSFileProviderManager.h`. The SDK declares no `getDomains` member, so a
    // bare `NSFileProviderManager.getDomains { ... }` is a compile error that
    // only surfaces on a macOS runner; and the header sits inside
    // `NS_ASSUME_NONNULL_BEGIN`, so the list is non-optional and a conditional
    // binding around it would not compile either.
    expect(providerModuleSource).toContain(
      'NSFileProviderManager.getDomainsWithCompletionHandler { domains, error in'
    );
    expect(providerModuleSource).not.toContain('NSFileProviderManager.getDomains {');
    expect(providerModuleSource).not.toContain('NSFileProviderManager.getDomains(');
    expect(providerModuleSource).not.toContain('guard let domains');
    expect(providerModuleSource).toContain('NSFileProviderManager.add(domain)');
    expect(providerModuleSource).not.toContain('domainAlreadyExists');
    expect(providerModuleSource).toContain('signalEnumerator(for: .rootContainer)');
  });
});

// Memoization of the decoded mirror index.
//
// The system asks a File Provider for one item at a time, so browsing a session
// folder with N files calls `ArtifactMirror` up to N times. Every lookup funnels
// through `manifest()`, which used to read and decode the whole index on each
// call, on the main thread of a memory-limited extension. The index is now
// decoded once per rewrite and kept on the mirror, keyed by the manifest file's
// own modification date and size. Xcode and a simulator are not available on
// this host, so the shape is asserted against the Swift source and the same
// algorithm is exercised in JS.

/** One `... {` header's body, matched by brace depth so a clause is read from the function it belongs to. */
function swiftFunctionBodyIn(source: string, sourceName: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start === -1) {
    throw new Error(`${sourceName} declares no "${signature}"`);
  }
  let depth = 0;
  for (let index = start + signature.length - 1; index < source.length; index += 1) {
    const character = source[index];
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start + signature.length, index);
      }
    }
  }
  throw new Error(`unterminated ${signature}`);
}

function swiftFunctionBody(signature: string): string {
  return swiftFunctionBodyIn(extensionSource, `${TARGET_NAME}Extension.swift`, signature);
}

function providerModuleBody(signature: string): string {
  return swiftFunctionBodyIn(providerModuleSource, 'ArtifactsProviderModule.swift', signature);
}

const manifestBody = swiftFunctionBody('func manifest() -> ArtifactManifest? {');
const manifestWithStampBody = swiftFunctionBody(
  'private func manifestWithStampLocked() -> (manifest: ArtifactManifest, stamp: ManifestStamp?)? {'
);
const sessionWithStampBody = swiftFunctionBody(
  'private func sessionWithStamp(id: String) -> (session: ArtifactManifest.Session, stamp: ManifestStamp?)? {'
);
const sessionBody = swiftFunctionBody('func session(id: String) -> ArtifactManifest.Session? {');
const fileBody = swiftFunctionBody(
  'func file(sessionId: String, fileId: String) -> ArtifactManifest.File? {'
);
const itemsBody = swiftFunctionBody(
  'func items(in container: ArtifactItemIdentifier) -> [ArtifactItem] {'
);
const fetchContentsBody = swiftFunctionBody(
  'func fetchContents(\n    for itemIdentifier: NSFileProviderItemIdentifier,\n    version requestedVersion: NSFileProviderItemVersion?,'
);

type MemoFile = { id: string; name: string; mime: string; size: number };
type MemoSession = { id: string; title: string; files: MemoFile[] };
type MemoManifest = { version: number; sessions: MemoSession[] };
/**
 * What one read of the index file yields: its stamp and the decoded content. A
 * file that is not there has no stamp at all, which is what an absent read
 * reports.
 */
type MemoRead = { stamp: string | null; manifest: MemoManifest | null };

/**
 * `manifest()`'s memoization as a value: the decoded index is kept with the
 * stamp of the file it came from, and a call that sees the same stamp answers
 * from the cache without reading. A cache hit needs a stamp, so an absent read
 * can never match one; an absent, undecodable or unknown-version index caches
 * nothing and clears what was there, so it is re-read rather than pinning a
 * stale decode.
 */
function createMemoizedManifest(read: () => MemoRead): {
  reads: () => number;
  manifest: () => MemoManifest | null;
} {
  let reads = 0;
  let cached: MemoManifest | null = null;
  let cachedStamp: string | null = null;
  return {
    reads: () => reads,
    manifest: () => {
      const { stamp, manifest } = read();
      if (cached !== null && stamp !== null && cachedStamp === stamp) {
        return cached;
      }
      reads += 1;
      if (manifest === null) {
        cached = null;
        cachedStamp = null;
        return null;
      }
      cached = manifest;
      cachedStamp = stamp;
      return manifest;
    },
  };
}

describe('artifacts File Provider manifest memoization', () => {
  it('holds the cache on the mirror reference behind a lock', () => {
    // A reference type so one decode survives the item callbacks that share one
    // mirror, `@unchecked Sendable` like `KiloAppActionBridge` because the lock
    // is the whole synchronization story.
    expect(extensionSource).not.toMatch(/\bstruct ArtifactMirror\b/u);
    expect(extensionSource).toMatch(/\bfinal class ArtifactMirror\b[^{]*\{/u);
    expect(extensionSource).toContain('@unchecked Sendable');
    expect(extensionSource).toContain('private let lock = NSLock()');
    expect(manifestBody).toContain('lock.lock()');
    expect(manifestBody).toContain('defer { lock.unlock() }');
    expect(manifestBody).toContain('manifestWithStampLocked()');
    expect(sessionWithStampBody).toContain('lock.lock()');
    expect(sessionWithStampBody).toContain('defer { lock.unlock() }');
    expect(sessionWithStampBody).toContain('manifestWithStampLocked()');
    expect(extensionSource).toContain('private var cachedManifest: ArtifactManifest?');
    expect(extensionSource).toMatch(/private struct ManifestStamp: Equatable \{/u);
  });

  it('keys the cache on the manifest file stamp the mirror rewrites', () => {
    // The app rewrites `manifest.json` wholesale, so its modification date and
    // size together change whenever the content does.
    expect(extensionSource).toContain('forKeys: [.contentModificationDateKey, .fileSizeKey]');
    expect(extensionSource).toContain('.contentModificationDateKey');
    expect(extensionSource).toContain('.fileSizeKey');
    expect(manifestWithStampBody).toContain('cachedStamp = stamp');
  });

  it('returns the cached manifest when the stamp matches and re-reads when it changes', () => {
    // The stamp comparison is the cache-hit return path and it sits before the
    // read, so a matching stamp never touches the file.
    const comparison = manifestWithStampBody.indexOf('cachedStamp == stamp');
    const read = manifestWithStampBody.indexOf('Data(contentsOf: url)');
    expect(comparison).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(-1);
    expect(comparison).toBeLessThan(read);

    // The same algorithm as the Swift, so the contract is a behaviour and not
    // only a shape.
    const first: MemoManifest = {
      version: 1,
      sessions: [
        {
          id: 'sess_01HZ',
          title: 'Fix',
          files: [{ id: 'part_a1', name: 'summary.md', mime: 'text/markdown', size: 10 }],
        },
      ],
    };
    let current: MemoRead = { stamp: 'modified:1 size:100', manifest: first };
    const mirror = createMemoizedManifest(() => current);
    expect(mirror.manifest()).toBe(first);
    expect(mirror.reads()).toBe(1);

    // Same stamp: the system's next item callback decodes nothing.
    expect(mirror.manifest()).toBe(first);
    expect(mirror.reads()).toBe(1);

    // A rewritten index has a new stamp, so the decode runs again.
    const second: MemoManifest = { version: 1, sessions: [] };
    current = { stamp: 'modified:2 size:2', manifest: second };
    expect(mirror.manifest()).toBe(second);
    expect(mirror.reads()).toBe(2);

    // An absent or unknown-version index caches nothing: it reads as absent
    // every time instead of pinning the last index.
    current = { stamp: 'modified:3 size:0', manifest: null };
    expect(mirror.manifest()).toBeNull();
    expect(mirror.manifest()).toBeNull();
    expect(mirror.reads()).toBe(4);
  });

  it('serves a decode only while a stamp backs it, and drops it otherwise', () => {
    // The cache-hit guard binds a non-nil stamp first, so an absent read — which
    // reports no stamp — can never compare equal to the stamp a decode was
    // stored under. The unreachable container and the failed
    // read/decode/version gate are the only other ways out, and both clear the
    // entry: a missing, undecodable or unknown-version index holds nothing
    // instead of leaving the last decode to be served when the stamp matches
    // again.
    expect(manifestWithStampBody).toContain(
      'if let cached = cachedManifest, let stamp, cachedStamp == stamp'
    );
    expect(manifestWithStampBody.match(/cachedManifest = nil/gu)).toHaveLength(3);
    expect(manifestWithStampBody.match(/cachedStamp = nil/gu)).toHaveLength(3);
    expect(manifestWithStampBody).toMatch(
      /if ArtifactLockState\.isWithheld\(\) \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil[\s\S]*?return nil/u
    );
    expect(manifestWithStampBody).toMatch(
      /guard let url = Self\.manifestURL\(\) else \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil/u
    );
    expect(manifestWithStampBody).toMatch(
      /guard let data = try\? Data\(contentsOf: url\),[\s\S]*?manifest\.version == Self\.supportedManifestVersion[\s\S]*?else \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil/u
    );

    // The same algorithm as the Swift, so the invalidation is a behaviour and
    // not only a shape: a file that went away is re-read when it comes back,
    // even carrying the stamp it had before.
    const restored: MemoManifest = { version: 1, sessions: [] };
    let current: MemoRead = { stamp: 'modified:1 size:100', manifest: restored };
    const mirror = createMemoizedManifest(() => current);
    expect(mirror.manifest()).toBe(restored);
    expect(mirror.reads()).toBe(1);

    // The index is gone: the read reports no stamp and no manifest.
    current = { stamp: null, manifest: null };
    expect(mirror.manifest()).toBeNull();
    expect(mirror.reads()).toBe(2);

    // Back with the same stamp: the decode runs again, because the absent read
    // left nothing to serve.
    current = { stamp: 'modified:1 size:100', manifest: restored };
    expect(mirror.manifest()).toBe(restored);
    expect(mirror.reads()).toBe(3);
  });

  it('decodes ArtifactManifest at exactly one site', () => {
    // One decode site is what makes the memoization the whole fix: a second
    // `JSONDecoder().decode(ArtifactManifest...)` would decode per lookup again.
    const decodeSites = [
      ...extensionSource.matchAll(/JSONDecoder\(\)\.decode\(\s*ArtifactManifest\.self/gu),
    ];
    expect(decodeSites).toHaveLength(1);
    expect(manifestWithStampBody).toContain('JSONDecoder().decode(ArtifactManifest.self');
  });

  it('resolves every lookup through the memoized manifest', () => {
    // No lookup reads or decodes on its own; they all funnel through
    // `manifest()`, so one enumeration decodes once.
    for (const body of [sessionBody, fileBody, itemsBody]) {
      expect(body).not.toContain('Data(contentsOf:');
      expect(body).not.toContain('JSONDecoder()');
    }
    expect(sessionBody).toContain('manifest()?.sessions.first');
    expect(fileBody).toContain('session(id: sessionId)?.files.first');
    expect(itemsBody).toContain('manifest()?.sessions ?? []');
    expect(itemsBody).toContain('guard let snapshot = sessionWithStamp(id: sessionId) else');
  });
});

// Per-session filename memoization.
//
// The system asks for one item at a time and then fetches its contents, so a
// session with N files used to run the sanitizer and deduplicator over all N
// entries on every item lookup: O(N^2) work for one browse. The mirror now
// resolves each session once per manifest stamp, serves both enumeration and
// per-item lookups from that cache, and shares one mirror with the enumerator.
// Xcode and a simulator are unavailable here, so the shape is pinned against
// the Swift source and the same cache algorithm is exercised in JS.

type CachedFile = { id: string; name: string; mime: string; size: number };
type CachedSession = { id: string; files: CachedFile[] };
type CachedManifest = { sessions: CachedSession[] };

type CachedSessionSnapshot = {
  session: CachedSession;
  stamp: string | null;
};

type CachedResolver = {
  setRead: (stamp: string | null, manifest: CachedManifest | null) => void;
  setNow: (value: number) => void;
  invalidate: () => void;
  session: (sessionId: string) => CachedSession | undefined;
  items: (sessionId: string, afterSessionSnapshot?: () => void) => string[];
  resolvedFilename: (
    file: CachedFile,
    sessionId: string,
    afterSessionSnapshot?: () => void
  ) => string;
  workCount: () => number;
};

const CACHED_FILENAME_MAX_BYTES = 200;
const utf8Encoder = new TextEncoder();
const utf8ByteLength = (value: string): number => utf8Encoder.encode(value).length;

/** Swift's `ArtifactFileName.splitExtension`: the stem and the dot-extension. */
function splitFilenameExtension(name: string): { stem: string; extension: string } {
  const start = name.lastIndexOf('.');
  if (start > 0 && start < name.length - 1) {
    return { stem: name.slice(0, start), extension: name.slice(start) };
  }
  return { stem: name, extension: '' };
}

/** Swift's `ArtifactFileName.truncateUtf8`: trim without splitting a code point. */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  let result = '';
  let used = 0;
  for (const character of value) {
    const bytes = utf8ByteLength(character);
    if (used + bytes > maxBytes) {
      break;
    }
    result += character;
    used += bytes;
  }
  return result;
}

/**
 * The mirror's per-session filename cache as a value, including the manifest
 * stamp gate, TTL (negative elapsed expires), bounded LRU order and explicit
 * invalidation. `workCount` counts sanitizer calls so O(N) versus O(N^2) is a
 * deterministic structural assertion rather than a wall-clock one.
 */
function createCachedFilenameResolver(options: {
  maxSessions: number;
  ttlMs: number;
  sanitize: (file: CachedFile) => string;
}): CachedResolver {
  type Entry = {
    stamp: string;
    ordered: string[];
    byId: Map<string, string>;
    createdAt: number;
  };
  let now = 0;
  let work = 0;
  let readStamp: string | null = null;
  let readManifest: CachedManifest | null = null;
  let cachedManifest: CachedManifest | null = null;
  let cachedStamp: string | null = null;
  const cache = new Map<string, Entry>();
  const order: string[] = [];

  const clearFilenames = (): void => {
    cache.clear();
    order.length = 0;
  };

  const touch = (sessionId: string): void => {
    const index = order.indexOf(sessionId);
    if (index !== -1) {
      order.splice(index, 1);
    }
    order.push(sessionId);
  };

  const manifestWithStamp = (): { manifest: CachedManifest; stamp: string | null } | null => {
    if (readManifest === null) {
      clearFilenames();
      cachedManifest = null;
      cachedStamp = null;
      return null;
    }
    if (cachedManifest !== null && readStamp !== null && cachedStamp === readStamp) {
      return { manifest: cachedManifest, stamp: readStamp };
    }
    clearFilenames();
    cachedManifest = readManifest;
    cachedStamp = readStamp;
    return { manifest: readManifest, stamp: readStamp };
  };

  const compute = (session: CachedSession): { ordered: string[]; byId: Map<string, string> } => {
    const taken = new Set<string>();
    const ordered: string[] = [];
    const byId = new Map<string, string>();
    for (const file of session.files) {
      work += 1;
      let name = options.sanitize(file);
      if (taken.has(name)) {
        const { stem, extension } = splitFilenameExtension(name);
        const boundedExtension = truncateUtf8Bytes(extension, CACHED_FILENAME_MAX_BYTES / 2);
        for (let index = 2; index <= taken.size + 2; index += 1) {
          const suffix = ` (${index})`;
          const stemBudget =
            CACHED_FILENAME_MAX_BYTES - utf8ByteLength(boundedExtension) - utf8ByteLength(suffix);
          const candidate = `${truncateUtf8Bytes(stem, stemBudget)}${suffix}${boundedExtension}`;
          if (!taken.has(candidate)) {
            name = candidate;
            break;
          }
        }
      }
      taken.add(name);
      ordered.push(name);
      byId.set(file.id, name);
    }
    return { ordered, byId };
  };

  const resolve = (
    session: CachedSession,
    stamp: string | null
  ): { ordered: string[]; byId: Map<string, string> } => {
    if (stamp === null) {
      return compute(session);
    }
    if (cachedManifest !== null && cachedStamp === stamp) {
      const entry = cache.get(session.id);
      if (entry?.stamp === stamp) {
        const elapsed = now - entry.createdAt;
        if (elapsed >= 0 && elapsed < options.ttlMs) {
          touch(session.id);
          return { ordered: entry.ordered, byId: entry.byId };
        }
        cache.delete(session.id);
        const index = order.indexOf(session.id);
        if (index !== -1) {
          order.splice(index, 1);
        }
      }
    }
    const resolved = compute(session);
    if (cachedManifest !== null && cachedStamp === stamp) {
      cache.set(session.id, {
        stamp,
        ordered: resolved.ordered,
        byId: resolved.byId,
        createdAt: now,
      });
      touch(session.id);
      while (cache.size > options.maxSessions) {
        const oldest = order.shift();
        if (oldest !== undefined) {
          cache.delete(oldest);
        }
      }
    }
    return resolved;
  };

  const sessionWithStamp = (sessionId: string): CachedSessionSnapshot | undefined => {
    const current = manifestWithStamp();
    if (current === null) {
      return undefined;
    }
    const session = current.manifest.sessions.find(candidate => candidate.id === sessionId);
    if (session === undefined) {
      return undefined;
    }
    return { session, stamp: current.stamp };
  };

  const sessionOf = (sessionId: string): CachedSession | undefined =>
    sessionWithStamp(sessionId)?.session;

  return {
    setRead: (stamp, value) => {
      readStamp = stamp;
      readManifest = value;
    },
    setNow: value => {
      now = value;
    },
    invalidate: () => {
      cachedManifest = null;
      cachedStamp = null;
      clearFilenames();
    },
    session: sessionOf,
    items: (sessionId, afterSessionSnapshot) => {
      const snapshot = sessionWithStamp(sessionId);
      afterSessionSnapshot?.();
      return snapshot === undefined ? [] : resolve(snapshot.session, snapshot.stamp).ordered;
    },
    resolvedFilename: (file, sessionId, afterSessionSnapshot) => {
      const snapshot = sessionWithStamp(sessionId);
      afterSessionSnapshot?.();
      if (snapshot === undefined) {
        return options.sanitize(file);
      }
      return resolve(snapshot.session, snapshot.stamp).byId.get(file.id) ?? options.sanitize(file);
    },
    workCount: () => work,
  };
}

const cachedFiles: CachedFile[] = Array.from({ length: 40 }, (_, index) => ({
  id: index < 2 ? 'duplicate-id' : `file-${index}`,
  name: index < 12 ? 'report.txt' : `artifact-${index}.txt`,
  mime: 'text/plain',
  size: index + 1,
}));

const cachedFileAt = (index: number): CachedFile => {
  const file = cachedFiles[index];
  if (file === undefined) {
    throw new Error(`missing cached file ${index}`);
  }
  return file;
};

describe('artifacts File Provider per-session filename cache', () => {
  it('pins the cache shape, bounds, invalidation and shared mirror wiring', () => {
    expect(extensionSource).toContain('static let maxCachedSessions = 64');
    expect(extensionSource).toContain('static let filenameCacheTTL: TimeInterval = 5 * 60');
    expect(extensionSource).toContain(
      'private var filenameCache: [String: FilenameCacheEntry] = [:]'
    );
    expect(extensionSource).toContain('private var filenameCacheOrder: [String] = []');

    const resolverBody = swiftFunctionBody('private func resolvedFilenames(');
    expect(resolverBody).toContain('lock.lock()');
    expect(resolverBody).toContain('lock.unlock()');
    expect(resolverBody).toContain('filenameCache[sessionId]');
    expect(resolverBody).toContain('cachedStamp == stamp');
    expect(resolverBody).toContain('entry.stamp == stamp');
    expect(resolverBody).toContain('elapsed >= 0 && elapsed < Self.filenameCacheTTL');
    expect(resolverBody).toContain('touchFilenameCacheLocked(sessionId)');
    expect(resolverBody).toContain('storeFilenameCacheLocked(');

    const storeBody = swiftFunctionBody('private func storeFilenameCacheLocked(');
    expect(storeBody).toContain('while filenameCache.count > Self.maxCachedSessions');
    expect(storeBody).toContain('filenameCache.removeValue(forKey: oldest)');

    const singleBody = swiftFunctionBody(
      'func resolvedFilename(for file: ArtifactManifest.File, inSession sessionId: String) -> String {'
    );
    expect(singleBody).toContain('sessionWithStamp(id: sessionId)');
    expect(singleBody).toContain('resolvedFilenames(');
    expect(singleBody).toContain('for: snapshot.session,');
    expect(singleBody).toContain('stamp: snapshot.stamp');
    expect(singleBody).toContain('filenames.byId[file.id]');

    expect(itemsBody).toContain('resolvedFilenames(');
    expect(itemsBody).toContain('for: snapshot.session,');
    expect(itemsBody).toContain('stamp: snapshot.stamp');
    expect(itemsBody).toContain('filenames.ordered[index]');

    const delegateBody = swiftFunctionBody(
      'private func resolvedFilename(file: ArtifactManifest.File, sessionId: String) -> String {'
    );
    expect(delegateBody).toContain('mirror.resolvedFilename(for: file, inSession: sessionId)');
    expect(delegateBody).not.toContain('mirror.session');
    expect(delegateBody).not.toContain('ArtifactFileName.unique');

    // Enumeration and item callbacks share the extension's mirror instance so
    // enumeration warms the caches the later callbacks read.
    expect(extensionSource).toContain('ArtifactsEnumerator(container: .root, mirror: mirror)');
    expect(extensionSource).toContain(
      'ArtifactsEnumerator(container: .session(sessionId), mirror: mirror)'
    );
    expect(extensionSource).toContain('ArtifactsEnumerator(container: .unknown, mirror: mirror)');
    expect(extensionSource).toContain('private let mirror: ArtifactMirror');
    expect(extensionSource).toContain(
      'init(container: ArtifactItemIdentifier, mirror: ArtifactMirror = ArtifactMirror())'
    );

    // Explicit teardown invalidation and every manifest failure/changed-stamp
    // path clears the filename cache.
    const extensionInvalidateBody = swiftFunctionBody('func invalidate() {');
    expect(extensionInvalidateBody).toContain('mirror.invalidateCache()');
    const invalidateCacheBody = swiftFunctionBody('func invalidateCache() {');
    expect(invalidateCacheBody).toContain('cachedManifest = nil');
    expect(invalidateCacheBody).toContain('cachedStamp = nil');
    expect(invalidateCacheBody).toContain('clearFilenameCacheLocked()');
    expect(manifestWithStampBody.match(/clearFilenameCacheLocked\(\)/gu)).toHaveLength(4);
    expect(extensionSource).toContain(
      'if ArtifactLockState.isWithheld() {\n      clearFilenameCacheLocked()\n      cachedManifest = nil'
    );
  });

  it('reads each session and its manifest stamp under one lock', () => {
    // `session` and filename resolution are separate lock acquisitions, so the
    // resolution path must take a snapshot that carries the manifest stamp it
    // was read under and validate that exact stamp on both cache hit and store.
    expect(sessionWithStampBody).toContain('lock.lock()');
    expect(sessionWithStampBody).toContain('defer { lock.unlock() }');
    expect(sessionWithStampBody).toContain('manifestWithStampLocked()');
    expect(sessionWithStampBody).toContain('return (session, snapshot.stamp)');

    expect(itemsBody).toContain('guard let snapshot = sessionWithStamp(id: sessionId) else');
    expect(itemsBody).toContain('stamp: snapshot.stamp');

    const singleBody = swiftFunctionBody(
      'func resolvedFilename(for file: ArtifactManifest.File, inSession sessionId: String) -> String {'
    );
    expect(singleBody).toContain('guard let snapshot = sessionWithStamp(id: sessionId) else');
    expect(singleBody).toContain('stamp: snapshot.stamp');

    const resolverBody = swiftFunctionBody('private func resolvedFilenames(');
    expect(resolverBody).toContain('stamp: ManifestStamp?');
    expect(resolverBody).not.toContain('let snapshotStamp');
    expect(resolverBody.match(/if cachedManifest != nil, cachedStamp == stamp/gu)).toHaveLength(2);
  });

  it('never pairs a stale session snapshot with cached filenames from another manifest', () => {
    const resolver = createCachedFilenameResolver({
      maxSessions: 64,
      ttlMs: 300_000,
      sanitize: file => file.name,
    });
    const oldShared: CachedFile = {
      id: 'shared',
      name: 'old.txt',
      mime: 'text/plain',
      size: 1,
    };
    const older: CachedManifest = {
      sessions: [
        {
          id: 'session-a',
          files: [oldShared, { id: 'other', name: 'old-other.txt', mime: 'text/plain', size: 2 }],
        },
      ],
    };
    const newer: CachedManifest = {
      sessions: [
        {
          id: 'session-a',
          files: [{ id: 'shared', name: 'new.txt', mime: 'text/plain', size: 3 }],
        },
      ],
    };
    resolver.setRead('modified:1 size:100', older);

    // Another thread loads the rewritten manifest and warms its filename cache
    // after this enumeration captured the older session but before it resolves
    // names. The older enumeration must keep its own names and length instead
    // of indexing the newer manifest's shorter array.
    const enumerated = resolver.items('session-a', () => {
      resolver.setRead('modified:2 size:100', newer);
      expect(resolver.items('session-a')).toEqual(['new.txt']);
    });
    expect(enumerated).toEqual(['old.txt', 'old-other.txt']);
    expect(resolver.workCount()).toBe(3);
    // The stale computation was not stored under the newer stamp, so the newer
    // session is still served from its own cache entry.
    expect(resolver.items('session-a')).toEqual(['new.txt']);
    expect(resolver.workCount()).toBe(3);

    // The same interleaving through a single-item lookup must also resolve the
    // older file against the older snapshot rather than the newer cache entry.
    resolver.setRead('modified:1 size:100', older);
    const staleResolved = resolver.resolvedFilename(oldShared, 'session-a', () => {
      resolver.setRead('modified:2 size:100', newer);
      expect(resolver.items('session-a')).toEqual(['new.txt']);
    });
    expect(staleResolved).toBe('old.txt');
  });

  it('does not store stale session filenames under a rewritten manifest stamp', () => {
    const resolver = createCachedFilenameResolver({
      maxSessions: 64,
      ttlMs: 300_000,
      sanitize: file => file.name,
    });
    const oldFile: CachedFile = { id: 'shared', name: 'old.txt', mime: 'text/plain', size: 1 };
    const newFile: CachedFile = { id: 'shared', name: 'new.txt', mime: 'text/plain', size: 3 };
    const older: CachedManifest = { sessions: [{ id: 'session-a', files: [oldFile] }] };
    const newer: CachedManifest = { sessions: [{ id: 'session-a', files: [newFile] }] };
    resolver.setRead('modified:1 size:100', older);

    // The manifest is reloaded while this lookup holds the older snapshot, but
    // nothing has resolved the newer session yet, so its filename cache is
    // empty when the stale computation finishes.
    const resolved = resolver.resolvedFilename(oldFile, 'session-a', () => {
      resolver.setRead('modified:2 size:100', newer);
      expect(resolver.session('session-a')?.files[0]?.name).toBe('new.txt');
    });
    expect(resolved).toBe('old.txt');
    expect(resolver.workCount()).toBe(1);
    // The stale byId dictionary was not stored under the newer stamp: the
    // newer session resolves its own duplicate file id to its own name.
    expect(resolver.resolvedFilename(newFile, 'session-a')).toBe('new.txt');
    expect(resolver.workCount()).toBe(2);
  });

  it('resolves a session once per manifest stamp, not once per item lookup', () => {
    const resolver = createCachedFilenameResolver({
      maxSessions: 64,
      ttlMs: 5 * 60 * 1000,
      sanitize: file => file.name,
    });
    const manifest: CachedManifest = {
      sessions: [{ id: 'session-a', files: cachedFiles }],
    };
    resolver.setRead('modified:1 size:100', manifest);

    const enumerated = resolver.items('session-a');
    expect(enumerated).toHaveLength(cachedFiles.length);
    // Duplicate names take ordered counter suffixes before the extension,
    // matching Swift's `ArtifactFileName.unique`.
    expect(enumerated.slice(0, 3)).toEqual(['report.txt', 'report (2).txt', 'report (3).txt']);
    // One O(N) pass, and duplicate file ids resolve to the last entry's name
    // exactly as the previous full-session loop did.
    expect(resolver.workCount()).toBe(cachedFiles.length);
    for (const [index, file] of cachedFiles.entries()) {
      // The two entries sharing `duplicate-id` both resolve to the last
      // matching entry's name, exactly as the old full-session loop did.
      expect(resolver.resolvedFilename(file, 'session-a')).toBe(
        file.id === 'duplicate-id' ? enumerated[1] : enumerated[index]
      );
    }
    expect(resolver.workCount()).toBe(cachedFiles.length);
    expect(resolver.resolvedFilename(cachedFileAt(0), 'session-a')).toBe('report (2).txt');
    expect(resolver.workCount()).toBe(cachedFiles.length);

    // A changed manifest stamp invalidates the cache and resolves the new
    // session once; the old stamp cannot serve stale names.
    const rewritten: CachedManifest = {
      sessions: [
        {
          id: 'session-a',
          files: [{ id: 'file-new', name: 'renamed.txt', mime: 'text/plain', size: 1 }],
        },
      ],
    };
    resolver.setRead('modified:2 size:2', rewritten);
    expect(resolver.items('session-a')).toEqual(['renamed.txt']);
    expect(resolver.workCount()).toBe(cachedFiles.length + 1);
    const renamed = rewritten.sessions[0]?.files[0];
    if (renamed === undefined) {
      throw new Error('missing renamed file');
    }
    expect(resolver.resolvedFilename(renamed, 'session-a')).toBe('renamed.txt');
    expect(resolver.workCount()).toBe(cachedFiles.length + 1);
  });

  it('expires entries by TTL, treats negative elapsed as expired, and bounds LRU', () => {
    const resolver = createCachedFilenameResolver({
      maxSessions: 2,
      ttlMs: 300,
      sanitize: file => file.name,
    });
    const session = (id: string, name: string): CachedSession => ({
      id,
      files: [{ id: `${id}-file`, name, mime: 'text/plain', size: 1 }],
    });
    const manifest: CachedManifest = {
      sessions: [
        session('one', 'one.txt'),
        session('two', 'two.txt'),
        session('three', 'three.txt'),
      ],
    };
    resolver.setRead('stamp:1', manifest);
    resolver.setNow(100);

    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.items('two')).toEqual(['two.txt']);
    // Touching one makes two the least recently used, so three evicts two.
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.items('three')).toEqual(['three.txt']);
    expect(resolver.workCount()).toBe(3);
    // Touching one again makes three the least recently used, so two evicts
    // three and one is still served from the cache.
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.workCount()).toBe(3);
    expect(resolver.items('two')).toEqual(['two.txt']);
    expect(resolver.workCount()).toBe(4);
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.workCount()).toBe(4);

    // At exactly the TTL the entry is expired; a negative elapsed interval
    // (clock moved backwards) is expired as well.
    resolver.setNow(100 + 300);
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.workCount()).toBe(5);
    resolver.setNow(50);
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.workCount()).toBe(6);

    // Explicit invalidation and a withheld/absent manifest both clear entries.
    resolver.invalidate();
    resolver.setNow(50);
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.workCount()).toBe(7);
    resolver.setRead(null, null);
    expect(resolver.items('one')).toEqual([]);
    resolver.setRead('stamp:1', manifest);
    expect(resolver.items('one')).toEqual(['one.txt']);
    expect(resolver.workCount()).toBe(8);
  });

  it('keeps enumeration and per-item lookups byte-identical and falls back cleanly', () => {
    const resolver = createCachedFilenameResolver({
      maxSessions: 64,
      ttlMs: 300_000,
      sanitize: file => `safe-${file.name}`,
    });
    const files: CachedFile[] = [
      { id: 'same', name: 'a.txt', mime: 'text/plain', size: 1 },
      { id: 'same', name: 'a.txt', mime: 'text/plain', size: 2 },
      { id: 'other', name: 'b.txt', mime: 'text/plain', size: 3 },
    ];
    resolver.setRead('stamp:same', { sessions: [{ id: 'session', files }] });
    const enumerated = resolver.items('session');
    expect(enumerated).toEqual(['safe-a.txt', 'safe-a (2).txt', 'safe-b.txt']);
    const duplicate = files[1];
    if (duplicate === undefined) {
      throw new Error('missing duplicate file');
    }
    expect(resolver.resolvedFilename(duplicate, 'session')).toBe('safe-a (2).txt');
    // A file from a missing session falls back to a safe sanitized name.
    expect(
      resolver.resolvedFilename({ id: 'x', name: 'x.txt', mime: 'text/plain', size: 1 }, 'missing')
    ).toBe('safe-x.txt');
  });
});

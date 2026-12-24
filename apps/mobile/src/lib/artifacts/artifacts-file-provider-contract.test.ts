/* eslint-disable max-lines -- the extension, the target plugin and the app module are one contract read from three sources */
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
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
const APP_GROUP_IDENTIFIER = 'group.com.kilocode.kiloapp';
const EXTENSION_POINT_IDENTIFIER = 'com.apple.fileprovider-nonui';
const PRINCIPAL_CLASS = `$(PRODUCT_MODULE_NAME).${TARGET_NAME}Extension`;
const PROVIDER_MODULE_NAME = 'ArtifactsProviderModule';
const PROVIDER_MODULE_JS_NAME = 'ArtifactsProvider';
// The domain identifier the app process registers (`ArtifactsProviderModule.swift`).
const FILE_PROVIDER_DOMAIN_IDENTIFIER = 'com.kilocode.kiloapp.artifacts';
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

const infoPlist = readMobileFile(`targets/${TARGET_NAME}/Info.plist`);
const entitlements = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}.entitlements`);
const extensionSource = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}Extension.swift`);
const pluginSource = readMobileFile('plugins/withArtifactFileProvider.js');
const appConfigSource = readMobileFile('app.config.ts');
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
    expect(infoPlist).toContain('<key>NSExtensionFileProviderDocumentGroup</key>');
    expect(infoPlist).toContain(`<string>${APP_GROUP_IDENTIFIER}</string>`);
    expect(entitlements).toContain('<key>com.apple.security.application-groups</key>');
    expect(entitlements).toContain(`<string>${APP_GROUP_IDENTIFIER}</string>`);
    // The app group is a three-way contract: the entitlement above, the JS
    // mirror's container lookup and the extension's own reader.
    expect(mirrorPathsSource).toContain(`ARTIFACT_APP_GROUP_ID = '${APP_GROUP_IDENTIFIER}'`);
    expect(extensionSource).toContain(`appGroupIdentifier = "${APP_GROUP_IDENTIFIER}"`);
  });

  it('withholds the mirror behind Biometric App Lock', () => {
    // The extension process has no JS running, so it reads the app lock terms
    // from the shared app group defaults before touching the cache or disk.
    expect(extensionSource).toContain('enum ArtifactLockState {');
    expect(extensionSource).toContain('static func isWithheld(now: Date = Date()) -> Bool {');
    const guardIndex = manifestBody.indexOf('ArtifactLockState.isWithheld()');
    expect(guardIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(manifestBody.indexOf('Self.manifestURL()'));
    expect(guardIndex).toBeLessThan(manifestBody.indexOf('cachedStamp == stamp'));
    expect(manifestBody).toMatch(
      /if ArtifactLockState\.isWithheld\(\) \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil[\s\S]*?return nil/
    );

    const lockStateBody = swiftFunctionBody('static func isWithheld(now: Date = Date()) -> Bool {');
    // Fail closed: no shared suite or no settled switch withholds the mirror.
    expect(lockStateBody).toContain(
      'guard let defaults = UserDefaults(suiteName: ArtifactMirror.appGroupIdentifier) else {'
    );
    expect(lockStateBody).toMatch(
      /guard let defaults = UserDefaults\(suiteName:[\s\S]*?return true/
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
    expect(providerModuleSource).toContain(`appGroupIdentifier = "${APP_GROUP_IDENTIFIER}"`);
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
    expect(holderBody).toContain(
      'forSecurityApplicationGroupIdentifier: ArtifactMirror.appGroupIdentifier'
    );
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
    expect(extensionSource).toContain('filename: name,');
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
    // Enumeration resolves every entry through the sanitizer, in the
    // manifest's own order, so the first duplicate keeps its name and a later
    // one takes a counter suffix.
    expect(itemsBody).toContain('ArtifactFileName.sanitize(');
    expect(itemsBody).toContain('ArtifactFileName.unique(');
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
    // so the entitlement is carried in three places — the extension's
    // entitlements, the EAS app-extension entry, and the app target (whose
    // process performs the registration) — each gated to non-production, and
    // the Swift mode reads the Info.plist key the app config bakes under the
    // same gate (`#if DEBUG` would not fire: EAS builds non-production
    // profiles with the Release configuration). The contract test pins the
    // pairing so neither half drifts.
    expect(entitlements).toContain('com.apple.developer.fileprovider.testing-mode');
    expect(pluginSource).toContain("'com.apple.developer.fileprovider.testing-mode': true");
    expect(pluginSource).toContain("process.env.EAS_BUILD_PROFILE === 'production'");
    expect(pluginSource).toContain(String.raw`com\.apple\.developer\.fileprovider\.testing-mode`);
    expect(providerModuleSource).toContain('domain.testingModes = [.alwaysEnabled]');
    expect(providerModuleSource).toContain('KiloArtifactsFileProviderTesting');
    expect(appConfigSource).toContain("'com.apple.developer.fileprovider.testing-mode': true");
    expect(appConfigSource).toContain('...(isProductionBuild');
    expect(appConfigSource).toContain('KiloArtifactsFileProviderTesting');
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
  const appGroupIdentifier = /const APP_GROUP_IDENTIFIER = '([^']+)'/.exec(pluginSource)?.[1];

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
    expect(infoPlist).toContain(`<string>${appGroupIdentifier}</string>`);
    expect(entitlements).toContain(`<string>${appGroupIdentifier}</string>`);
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
    expect(extensionSource).toContain('private var cachedManifest: ArtifactManifest?');
    expect(extensionSource).toMatch(/private struct ManifestStamp: Equatable \{/u);
  });

  it('keys the cache on the manifest file stamp the mirror rewrites', () => {
    // The app rewrites `manifest.json` wholesale, so its modification date and
    // size together change whenever the content does.
    expect(extensionSource).toContain('forKeys: [.contentModificationDateKey, .fileSizeKey]');
    expect(extensionSource).toContain('.contentModificationDateKey');
    expect(extensionSource).toContain('.fileSizeKey');
    expect(manifestBody).toContain('cachedStamp = stamp');
  });

  it('returns the cached manifest when the stamp matches and re-reads when it changes', () => {
    // The stamp comparison is the cache-hit return path and it sits before the
    // read, so a matching stamp never touches the file.
    const comparison = manifestBody.indexOf('cachedStamp == stamp');
    const read = manifestBody.indexOf('Data(contentsOf: url)');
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
    expect(manifestBody).toContain(
      'if let cached = cachedManifest, let stamp, cachedStamp == stamp'
    );
    expect(manifestBody.match(/cachedManifest = nil/gu)).toHaveLength(3);
    expect(manifestBody.match(/cachedStamp = nil/gu)).toHaveLength(3);
    expect(manifestBody).toMatch(
      /if ArtifactLockState\.isWithheld\(\) \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil[\s\S]*?return nil/u
    );
    expect(manifestBody).toMatch(
      /guard let url = Self\.manifestURL\(\) else \{[\s\S]*?cachedManifest = nil[\s\S]*?cachedStamp = nil/u
    );
    expect(manifestBody).toMatch(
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
    expect(manifestBody).toContain('JSONDecoder().decode(ArtifactManifest.self');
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
    expect(itemsBody).toContain('guard let session = session(id: sessionId) else');
  });
});

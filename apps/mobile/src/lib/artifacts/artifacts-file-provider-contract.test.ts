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

import { swiftBlockBodyIn } from '@/test/swift-block-body';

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
  bundleIdentifier: string;
  appGroupIdentifier: string;
  appGroupInfoPlistKey: string;
  widgetTargetName: string;
  homeWidgetRefreshKeychainSuffix: string;
  fileProviderTestingModeEntitlement: string;
  fileProviderTestingInfoPlistKey: string;
} = JSON.parse(readMobileFile('plugins/ios-app-contract.json'));
const ARTIFACT_MIRROR_CONTRACT: {
  mirrorDirectoryName: string;
  sessionsDirectoryName: string;
  manifestFileName: string;
  manifestVersion: number;
  manifestKeys: Record<string, string>;
} = JSON.parse(readMobileFile('plugins/artifact-mirror-contract.json'));
const APP_GROUP_IDENTIFIER = IOS_APP_CONTRACT.appGroupIdentifier;
const FILE_PROVIDER_TESTING_MODE_ENTITLEMENT = IOS_APP_CONTRACT.fileProviderTestingModeEntitlement;
const FILE_PROVIDER_TESTING_INFO_PLIST_KEY = IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey;
const infoPlist = readMobileFile(`targets/${TARGET_NAME}/Info.plist`);
const entitlements = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}.entitlements`);
const extensionSource = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}Extension.swift`);
const coreSource = readMobileFile(`targets/${TARGET_NAME}/ArtifactMirrorCore.swift`);
const contractSource = readMobileFile(`targets/${TARGET_NAME}/ArtifactMirrorContract.swift`);
const swiftSource = `${extensionSource}\n${coreSource}`;
const pluginSource = readMobileFile('plugins/withArtifactFileProvider.js');
const appConfigSource = readMobileFile('app.config.ts');
const homeWidgetRefreshPluginSource = readMobileFile('plugins/withHomeWidgetRefresh.js');
const notificationFocusFilterPluginSource = readMobileFile(
  'plugins/withNotificationFocusFilter.js'
);
const widgetLocalizationsPluginSource = readMobileFile('plugins/withWidgetLocalizations.js');
const notificationFocusFilterStorageSource = readMobileFile(
  'modules/notification-focus-filter/ios/NotificationFocusFilterStorage.swift'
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
const lockTermsSource = readMobileFile('modules/artifacts-provider/ios/ArtifactLockTerms.swift');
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
    expect(coreSource).toContain('NSExtensionFileProviderDocumentGroup');
    expect(coreSource).toContain('Bundle.main.infoDictionary?["NSExtension"]');
    expect(coreSource).not.toContain(APP_GROUP_IDENTIFIER);
    // The prebuild plugin generates the extension's Info.plist document group
    // from the same contract instead of carrying a second literal.
    expect(pluginSource).toContain('NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER');
  });

  it('withholds the mirror behind Biometric App Lock', () => {
    // The extension process has no JS running, so it reads the app lock terms
    // from the shared app group defaults before touching the cache or disk.
    expect(extensionSource).toContain('enum ArtifactLockState {');
    expect(extensionSource).toContain('static func isWithheld(now: Date = Date()) -> Bool {');
    expect(extensionSource).toContain('isWithheld: { ArtifactLockState.isWithheld(now: $0) }');
    expect(coreSource).toContain('if isWithheld(now) {');
    expect(coreSource).toContain('return false');

    const lockStateBody = swiftFunctionBody('static func isWithheld(now: Date = Date()) -> Bool {');
    // Fail closed: no shared suite or no settled switch withholds the mirror.
    expect(lockStateBody).toContain('let appGroupIdentifier = ArtifactMirror.appGroupIdentifier');
    expect(lockStateBody).toContain('let defaults = UserDefaults(suiteName: appGroupIdentifier)');
    expect(lockStateBody).toMatch(
      /guard[\s\S]*?let appGroupIdentifier = ArtifactMirror\.appGroupIdentifier[\s\S]*?UserDefaults\(suiteName: appGroupIdentifier\)[\s\S]*?return true/
    );
    // A clear fence withholds before the lock switch or visibility is read.
    expect(lockStateBody).toContain(
      'guard !defaults.bool(forKey: ArtifactLockTerms.clearFencedKey) else {'
    );
    const clearFenceGuard = lockStateBody.indexOf(
      'guard !defaults.bool(forKey: ArtifactLockTerms.clearFencedKey) else {'
    );
    expect(clearFenceGuard).toBeLessThan(
      lockStateBody.indexOf(
        'guard defaults.object(forKey: ArtifactLockTerms.lockEnabledKey) != nil else {'
      )
    );
    expect(clearFenceGuard).toBeLessThan(
      lockStateBody.indexOf('guard defaults.bool(forKey: ArtifactLockTerms.lockEnabledKey) else {')
    );
    expect(lockStateBody).toContain(
      'guard defaults.object(forKey: ArtifactLockTerms.lockEnabledKey) != nil else {'
    );
    expect(lockStateBody).toMatch(
      /guard defaults\.object\(forKey: ArtifactLockTerms\.lockEnabledKey\) != nil else \{[\s\S]*?return true/
    );
    expect(lockStateBody).toContain(
      'guard defaults.bool(forKey: ArtifactLockTerms.lockEnabledKey) else {'
    );
    expect(lockStateBody).toContain(
      'guard defaults.bool(forKey: ArtifactLockTerms.visibleKey) else {'
    );
    expect(lockStateBody).toContain('if ArtifactLockTerms.hasBackgroundedWindow(in: defaults) {');
    expect(lockStateBody).toContain('ArtifactLockTerms.isGracePeriodExpired(');
    expect(lockStateBody).toContain('backgroundedAtMonotonicMs:');
    expect(lockStateBody).toContain('backgroundedBootId:');
    expect(lockStateBody).toContain('backgroundedBootIdKey');

    // The shared Swift file is the single owner of the persisted keys, lock
    // filename and grace-period expiry predicate; neither consumer duplicates
    // them.
    expect(lockTermsSource).toContain('enum ArtifactLockTerms {');
    const sharedKeys: [string, string][] = [
      ['lockEnabledKey', 'artifactsLockEnabled'],
      ['lockIntervalMsKey', 'artifactsLockIntervalMs'],
      ['backgroundedAtMsKey', 'artifactsBackgroundedAtMs'],
      ['backgroundedAtMonotonicMsKey', 'artifactsBackgroundedAtMonotonicMs'],
      ['backgroundedBootIdKey', 'artifactsBackgroundedBootId'],
      ['visibleKey', 'artifactsVisible'],
      ['clearFencedKey', 'artifactsClearFenced'],
    ];
    for (const [name, value] of sharedKeys) {
      expect(lockTermsSource).toContain(`static let ${name} = "${value}"`);
      expect(extensionSource).not.toContain(`"${value}"`);
      expect(providerModuleSource).not.toContain(`"${value}"`);
    }
    expect(lockTermsSource).toContain(
      'static let visibleLockFileName = "artifacts-provider-visible.lock"'
    );
    expect(extensionSource).not.toContain('"artifacts-provider-visible.lock"');
    expect(providerModuleSource).not.toContain('"artifacts-provider-visible.lock"');
    // Monotonic time is shared by both processes and ignores wall-clock
    // adjustments, so moving the device clock cannot extend the grace period.
    expect(lockTermsSource).toContain('static func monotonicNowMs() -> Double? {');
    expect(lockTermsSource).toContain('clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)');
    expect(lockTermsSource).toContain('guard nanoseconds != 0 else {');
    // The monotonic clock restarts on reboot, so a background window is bound
    // to the boot that recorded it and fails closed when the boot identity is
    // missing or has changed.
    expect(lockTermsSource).toContain('static func bootId() -> String? {');
    expect(lockTermsSource).toContain('sysctlbyname("kern.bootsessionuuid"');
    expect(lockTermsSource).toContain('sysctlbyname("kern.boottime"');
    const hasWindowBody = swiftFunctionBodyIn(
      lockTermsSource,
      'ArtifactLockTerms.swift',
      'static func hasBackgroundedWindow(in defaults: UserDefaults) -> Bool {'
    );
    expect(hasWindowBody).toContain('backgroundedBootIdKey');
    expect(lockTermsSource).toContain('static func recordBackgroundedWindow(');
    expect(lockTermsSource).toContain(
      'static func clearBackgroundedWindow(in defaults: UserDefaults) {'
    );
    const recordBody = swiftFunctionBodyIn(
      lockTermsSource,
      'ArtifactLockTerms.swift',
      'static func recordBackgroundedWindow('
    );
    expect(recordBody).toContain('defaults.set(nowMs(now), forKey: backgroundedAtMsKey)');
    expect(recordBody).toContain('backgroundedAtMonotonicMsKey');
    expect(recordBody).toContain('backgroundedBootIdKey');
    expect(recordBody).toContain('defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)');
    expect(recordBody).toContain('defaults.removeObject(forKey: backgroundedBootIdKey)');
    const clearBody = swiftFunctionBodyIn(
      lockTermsSource,
      'ArtifactLockTerms.swift',
      'static func clearBackgroundedWindow(in defaults: UserDefaults) {'
    );
    expect(clearBody).toContain('defaults.removeObject(forKey: backgroundedAtMsKey)');
    expect(clearBody).toContain('defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)');
    expect(clearBody).toContain('defaults.removeObject(forKey: backgroundedBootIdKey)');
    const expiryBody = swiftFunctionBodyIn(
      lockTermsSource,
      'ArtifactLockTerms.swift',
      'static func isGracePeriodExpired('
    );
    expect(expiryBody).toContain('backgroundedAtMonotonicMs: Double?');
    expect(expiryBody).toContain('guard intervalMs.isFinite else {');
    expect(expiryBody).toContain('guard backgroundedAtMs.isFinite, wallElapsed.isFinite else {');
    expect(expiryBody).toContain('let backgroundedAtMonotonicMs,');
    expect(expiryBody).toContain(
      'let monotonicElapsed = monotonicNowMs - backgroundedAtMonotonicMs'
    );
    expect(expiryBody).toContain('backgroundedBootId: String?');
    expect(expiryBody).toContain('let backgroundedBootId,');
    expect(expiryBody).toContain('let bootId,');
    expect(expiryBody).toContain('backgroundedBootId == bootId');
    expect(expiryBody).toContain('wallElapsed < 0 || wallElapsed >= interval');
    expect(expiryBody).toContain('monotonicElapsed < 0 || monotonicElapsed >= interval');
    const normalizeBody = swiftFunctionBodyIn(
      lockTermsSource,
      'ArtifactLockTerms.swift',
      'static func normalizedIntervalMs('
    );
    expect(normalizeBody).toContain('max(0, intervalMs)');

    // The app module and the extension agree on the shared suite and keys.
    expect(providerModuleSource).toContain(
      `forInfoDictionaryKey: "${IOS_APP_CONTRACT.appGroupInfoPlistKey}"`
    );
    expect(providerModuleSource).not.toContain(`"${APP_GROUP_IDENTIFIER}"`);
  });

  it('requires a foreground app process for persisted visibility', () => {
    // Foreground visibility is published with an exclusive lock on a shared
    // file; the system releases the lock when the app process ends, so the
    // extension can detect a stale visible flag after a crash or force quit.
    // The lock is released on backgrounding so suspension never holds it, and
    // the extension probes with a shared lock so concurrent probes do not
    // exclude each other.
    expect(extensionSource).toContain('import Darwin');
    expect(lockTermsSource).toContain(
      'static let visibleLockFileName = "artifacts-provider-visible.lock"'
    );

    const lockStateBody = swiftFunctionBody('static func isWithheld(now: Date = Date()) -> Bool {');
    const holderCall = lockStateBody.indexOf('return !isVisibleLockHeld()');
    expect(holderCall).toBeGreaterThan(-1);
    const backgroundedBranch = lockStateBody.indexOf(
      'if ArtifactLockTerms.hasBackgroundedWindow(in: defaults) {'
    );
    expect(backgroundedBranch).toBeGreaterThan(-1);
    expect(holderCall).toBeGreaterThan(backgroundedBranch);

    const holderBody = swiftFunctionBody('private static func isVisibleLockHeld() -> Bool {');
    expect(holderBody).toContain('let appGroupIdentifier = ArtifactMirror.appGroupIdentifier');
    expect(holderBody).toContain('forSecurityApplicationGroupIdentifier: appGroupIdentifier');
    expect(holderBody).toContain('ArtifactLockTerms.visibleLockFileName');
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
    expect(providerModuleSource).not.toContain('visibleLockFileName =');
    expect(providerModuleSource).toContain('ArtifactLockTerms.visibleLockFileName');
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
      visibleBody.indexOf('defaults.set(visible, forKey: ArtifactLockTerms.visibleKey)')
    );
    expect(
      visibleBody.indexOf('defaults.set(visible, forKey: ArtifactLockTerms.visibleKey)')
    ).toBeLessThan(visibleBody.indexOf('releaseVisibleLockLocked()'));

    const terminateBody = providerModuleBody('private func resetVisible() {');
    expect(terminateBody).toContain('writeVisibleLocked(false)');
    expect(terminateBody).toContain('releaseVisibleLockLocked()');

    const destroyBody = providerModuleBody('OnDestroy {');
    expect(destroyBody).toContain('self.resetVisible()');

    // Backgrounding records the grace window before releasing the lock, so
    // suspension does not keep a shared-container lock held.
    const backgroundBody = providerModuleBody('private func recordBackgrounded() {');
    expect(
      backgroundBody.indexOf('ArtifactLockTerms.recordBackgroundedWindow(in: defaults)')
    ).toBeGreaterThan(-1);
    expect(backgroundBody.indexOf('releaseVisibleLockLocked()')).toBeGreaterThan(
      backgroundBody.indexOf('ArtifactLockTerms.recordBackgroundedWindow(in: defaults)')
    );

    // Foreground return takes the lock before clearing the window.
    const foregroundBody = providerModuleBody('private func onForeground() {');
    expect(foregroundBody.indexOf('holdVisibleLockLocked()')).toBeGreaterThan(-1);
    expect(foregroundBody.indexOf('holdVisibleLockLocked()')).toBeLessThan(
      foregroundBody.indexOf('ArtifactLockTerms.clearBackgroundedWindow(in: defaults)')
    );
    expect(foregroundBody).toMatch(
      /else \{[\s\S]*?defaults\.set\(false, forKey: ArtifactLockTerms\.visibleKey\)[\s\S]*?releaseVisibleLockLocked\(\)/u
    );
  });

  it('derives the mirror layout and manifest contract from the shared JSON', () => {
    expect(mirrorSource).toContain(
      `ARTIFACT_MIRROR_MANIFEST_FILE_NAME = ARTIFACT_MIRROR_CONTRACT.manifestFileName`
    );
    expect(mirrorSource).toContain(
      `ARTIFACT_MIRROR_SESSIONS_DIR_NAME = ARTIFACT_MIRROR_CONTRACT.sessionsDirectoryName`
    );
    expect(mirrorPathsSource).toContain(
      `ARTIFACT_MIRROR_DIR_NAME = ARTIFACT_MIRROR_CONTRACT.mirrorDirectoryName`
    );
    expect(manifestWriterSource).toContain(
      `ARTIFACT_MIRROR_MANIFEST_VERSION = ARTIFACT_MIRROR_CONTRACT.manifestVersion`
    );
    // The Swift core reads the generated contract and decodes manifests through
    // the generated CodingKey enum instead of repeating the layout or keys.
    expect(coreSource).toContain('directoryName = ArtifactMirrorContract.directoryName');
    expect(coreSource).toContain(
      'sessionsDirectoryName = ArtifactMirrorContract.sessionsDirectoryName'
    );
    expect(coreSource).toContain('manifestFileName = ArtifactMirrorContract.manifestFileName');
    expect(coreSource).toContain(
      'supportedManifestVersion = ArtifactMirrorContract.supportedManifestVersion'
    );
    expect(coreSource).toContain('keyedBy: ArtifactMirrorContract.ManifestKey.self');
    expect(coreSource).not.toContain('manifestFileName = "manifest.json"');
    expect(coreSource).not.toContain('sessionsDirectoryName = "sessions"');
    expect(coreSource).not.toContain('directoryName = "artifacts"');
    expect(coreSource).not.toContain('supportedManifestVersion = 1');
    // `containerURL(forSecurityApplicationGroupIdentifier:)` is the only way an
    // extension process reaches the app group container.
    expect(extensionSource).toContain('forSecurityApplicationGroupIdentifier: appGroupIdentifier');
  });

  it('reports sessions as folders and their files as items', () => {
    expect(extensionSource).toContain('contentType: .folder');
    expect(extensionSource).toContain('filename: session.title');
    // The file item's filename is the session-resolved safe name, never the
    // raw manifest name (see the filename resolution test below).
    expect(coreSource).toContain('filenames.ordered[index]');
    expect(extensionSource).toContain('contentType: UTType(mimeType: file.mime) ?? .data');
  });

  it('resolves every file item filename to one safe unique canonical component', () => {
    // The manifest writer produces the canonical, sanitized, unique display
    // name. A valid manifest name is used verbatim; a stale or older index can
    // still carry a name with a path separator, a `..` component, a control or
    // bidi scalar, a whitespace-only label, an over-long value, or duplicate
    // names, which resolves to a deterministic safe component and a bounded
    // counter suffix before the name becomes a filename or staging path.
    expect(coreSource).toContain('enum ArtifactFileName {');
    expect(coreSource).toContain('static let maxBytes = 200');
    expect(coreSource).toContain('static let fallbackName = "artifact.bin"');
    expect(coreSource).toContain('static func isValid(_ name: String) -> Bool');
    expect(coreSource).toContain('static func resolve(_ name: String) -> String');
    expect(coreSource).toContain(
      'static func unique(_ name: String, taken: inout Set<String>) -> String'
    );
    expect(coreSource).toContain(
      'private static func isUnnameable(_ scalar: Unicode.Scalar) -> Bool'
    );
    const validatorBody = coreFunctionBody('static func isValid(_ name: String) -> Bool {');
    expect(validatorBody).toContain('!name.isEmpty');
    expect(validatorBody).toContain('name != "."');
    expect(validatorBody).toContain('name != ".."');
    // Separator checks inspect Unicode scalars: Swift's `String.contains("/")`
    // matches extended grapheme clusters, so a separator followed by a
    // combining scalar could slip through a `Character`-level check.
    expect(validatorBody).toContain('!name.unicodeScalars.contains("/")');
    expect(validatorBody).toContain(String.raw`!name.unicodeScalars.contains("\\")`);
    expect(validatorBody).toContain(String.raw`!name.unicodeScalars.contains("\0")`);
    expect(validatorBody).not.toContain('!name.contains("/")');
    expect(validatorBody).not.toContain(String.raw`!name.contains("\\")`);
    // Unnameable controls, bidi formatting, soft hyphen and zero width space
    // are refused, as are whitespace-only labels, so a stale index cannot
    // paint a control or reordered label in the Files app.
    expect(validatorBody).toContain(
      '!name.unicodeScalars.contains(where: { Self.isUnnameable($0) })'
    );
    expect(validatorBody).toContain(
      'name.unicodeScalars.contains(where: { !$0.properties.isWhitespace })'
    );
    const unnameableBody = coreFunctionBody(
      'private static func isUnnameable(_ scalar: Unicode.Scalar) -> Bool {'
    );
    for (const scalar of [
      'value <= 31',
      'value == 127',
      '(128...159).contains(value)',
      'value == 173',
      'value == 1564',
      'value == 8203',
      'value == 8206',
      'value == 8207',
      '(8234...8238).contains(value)',
      '(8294...8297).contains(value)',
    ]) {
      expect(unnameableBody).toContain(scalar);
    }
    expect(validatorBody).toContain('name.utf8.count <= maxBytes');
    // Enumeration resolves every entry through the mirror's cached per-session
    // resolver, which validates and disambiguates in the manifest's own order,
    // and per-item lookups share that one pass.
    const computeFilenamesBody = coreFunctionBody('private static func computeResolvedFilenames(');
    expect(computeFilenamesBody).toContain('var taken = Set<String>()');
    expect(computeFilenamesBody).toContain('ArtifactFileName.resolve(file.name)');
    expect(computeFilenamesBody).toContain('ArtifactFileName.unique(');
    expect(computeFilenamesBody).toContain('taken: &taken');
    expect(computeFilenamesBody).not.toContain('ArtifactFileName.sanitize');
    const uniqueBody = coreFunctionBody(
      'static func unique(_ name: String, taken: inout Set<String>) -> String {'
    );
    expect(uniqueBody).toContain('taken.insert(name).inserted');
    expect(uniqueBody).toContain('truncated(parts.stem, toBytes: stemBudget)');
    expect(uniqueBody).toContain('maxBytes');
    expect(sessionItemsBody).toContain('resolvedFilenames(');
    expect(sessionItemsBody).toContain('for: indexed,');
    expect(sessionItemsBody).toContain('snapshot: snapshot,');
    expect(sessionItemsBody).not.toContain('ArtifactFileName.sanitize(');
    expect(sessionItemsBody).not.toContain('ArtifactFileName.unique(');
    // The stage path holds the invariant at the boundary: the component it
    // appends to the per-fetch UUID directory is validated again, so an unsafe
    // name can never reach the path API.
    expect(coreSource).toContain('let stagedName = ArtifactFileName.resolve(filename)');
  });

  it('validates stale manifest names without reimplementing the manifest writer sanitizer', () => {
    expect(swiftSource).not.toContain('static func sanitize(');
    expect(swiftSource).not.toContain('sanitizeName');
    expect(swiftSource).not.toContain('splitExtension');
    expect(swiftSource).not.toContain('extensionForMime');
    // The manifest writer remains the single producer of canonical names; the
    // extension only validates, falls back, and disambiguates stale entries.
    expect(manifestWriterSource).toContain('export function safeArtifactDisplayName(');
    expect(manifestWriterSource).toContain('export function uniqueArtifactDisplayNames(');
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
    expect(pluginSource).toContain('config.extra?.isProductionBuild === true');
    expect(pluginSource).not.toContain('EAS_BUILD_PROFILE');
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
      bundleIdentifier: APP_BUNDLE_IDENTIFIER,
      appGroupIdentifier: EXPECTED_APP_GROUP_IDENTIFIER,
      appGroupInfoPlistKey: 'KiloAppGroupIdentifier',
      widgetTargetName: 'ExpoWidgetsTarget',
      homeWidgetRefreshKeychainSuffix: 'home-widget-refresh',
      fileProviderTestingModeEntitlement: EXPECTED_TESTING_MODE_ENTITLEMENT,
      fileProviderTestingInfoPlistKey: EXPECTED_TESTING_INFO_PLIST_KEY,
    });
    expect(IOS_APP_CONTRACT.appGroupIdentifier).toBe(`group.${IOS_APP_CONTRACT.bundleIdentifier}`);
    expect(APP_GROUP_IDENTIFIER).toBe(EXPECTED_APP_GROUP_IDENTIFIER);
    expect(FILE_PROVIDER_TESTING_MODE_ENTITLEMENT).toBe(EXPECTED_TESTING_MODE_ENTITLEMENT);
    expect(FILE_PROVIDER_TESTING_INFO_PLIST_KEY).toBe(EXPECTED_TESTING_INFO_PLIST_KEY);

    for (const source of [
      appConfigSource,
      pluginSource,
      homeWidgetRefreshPluginSource,
      notificationFocusFilterPluginSource,
      widgetLocalizationsPluginSource,
      assertExpoConfigSource,
    ]) {
      expect(source).toContain('ios-app-contract.json');
    }
    expect(appConfigSource).toContain('IOS_APP_CONTRACT.appGroupIdentifier');
    expect(appConfigSource).toContain('bundleIdentifier: IOS_APP_CONTRACT.bundleIdentifier');
    expect(appConfigSource).toContain(
      `bundleIdentifier: \`\${IOS_APP_CONTRACT.bundleIdentifier}.\${IOS_APP_CONTRACT.widgetTargetName}\``
    );
    expect(appConfigSource).toContain(
      '[IOS_APP_CONTRACT.appGroupInfoPlistKey]: IOS_APP_CONTRACT.appGroupIdentifier'
    );
    expect(appConfigSource).not.toContain('KiloAppGroupIdentifier');
    expect(appConfigSource).not.toContain('.ExpoWidgetsTarget');
    expect(homeWidgetRefreshPluginSource).toContain('GROUP = IOS_APP_CONTRACT.appGroupIdentifier');
    expect(homeWidgetRefreshPluginSource).toContain('TARGET = IOS_APP_CONTRACT.widgetTargetName');
    expect(homeWidgetRefreshPluginSource).toContain(
      `const KEYCHAIN = \`$(AppIdentifierPrefix)\${IOS_APP_CONTRACT.bundleIdentifier}.\${IOS_APP_CONTRACT.homeWidgetRefreshKeychainSuffix}\`;`
    );
    expect(homeWidgetRefreshPluginSource).not.toContain("const TARGET = 'ExpoWidgetsTarget'");
    expect(homeWidgetRefreshPluginSource).not.toContain('.home-widget-refresh`');
    expect(widgetLocalizationsPluginSource).toContain(
      'TARGET_NAME = IOS_APP_CONTRACT.widgetTargetName'
    );
    expect(widgetLocalizationsPluginSource).not.toContain(
      "const TARGET_NAME = 'ExpoWidgetsTarget'"
    );
    expect(notificationFocusFilterPluginSource).toContain(
      'DEFAULT_APP_GROUP_IDENTIFIER = IOS_APP_CONTRACT.appGroupIdentifier'
    );
    expect(notificationFocusFilterPluginSource).toContain(
      'APP_GROUP_INFO_PLIST_KEY = IOS_APP_CONTRACT.appGroupInfoPlistKey'
    );
    expect(notificationFocusFilterPluginSource).not.toContain('KiloAppGroupIdentifier');
    expect(notificationFocusFilterStorageSource).toContain(
      `forInfoDictionaryKey: "${IOS_APP_CONTRACT.appGroupInfoPlistKey}"`
    );
    expect(assertExpoConfigSource).toContain(
      'const BUNDLE_IDENTIFIER = IOS_APP_CONTRACT.bundleIdentifier;'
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
    expect(coreSource).toContain('copyItem(at: source, to: destination)');
  });

  it('stages every fetch under one temporary root and sweeps abandoned copies off path', () => {
    // The system takes ownership of the URL `fetchContents` hands it — it may
    // move or delete it — so the mirrored bytes are copied out first. A staged
    // copy nothing reclaims would leak up to the per-file cap on every open, so
    // staging schedules a throttled, coalesced sweep away from fetch setup and
    // teardown removes the root outright.
    expect(extensionSource).toContain(
      'private static func stage(source: URL, filename: String) throws -> URL'
    );
    expect(extensionSource).toContain(
      '.appendingPathComponent("ArtifactsFileProvider", isDirectory: true)'
    );
    expect(extensionSource).toContain('ArtifactStaging(root: stagingRoot)');
    expect(coreSource).toContain('static let stagedCopyLifetime: TimeInterval = 15 * 60');
    expect(coreSource).toContain('try? fileManager.removeItem(at: entry)');
    expect(coreSource).toContain('try? fileManager.removeItem(at: root)');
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
  const appGroupIdentifier = IOS_APP_CONTRACT.appGroupIdentifier;

  type FileProviderPluginConfig = {
    ios?: { bundleIdentifier?: string };
    modRequest?: { platformProjectRoot: string; projectRoot: string };
    modResults?: Record<string, unknown>;
    extra?: {
      isProductionBuild?: boolean;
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

  async function applyFileProviderPlugin(
    profile: 'production' | 'development',
    contract: typeof IOS_APP_CONTRACT = IOS_APP_CONTRACT,
    iosBundleIdentifier: string | null = contract.bundleIdentifier
  ) {
    const sourceDirectory = '/mobile/targets/ArtifactsFileProvider';
    const sharedDirectory = '/mobile/modules/artifacts-provider/ios';
    const targetDirectory = '/project/ios/ArtifactsFileProvider';
    const files = new Map<string, string>([
      [`${sourceDirectory}/ArtifactsFileProvider.entitlements`, entitlements],
      [`${sourceDirectory}/Info.plist`, infoPlist],
      [`${sourceDirectory}/ArtifactsFileProviderExtension.swift`, ''],
      [`${sourceDirectory}/ArtifactMirrorContract.swift`, '// stale prebuild placeholder'],
      [`${sharedDirectory}/ArtifactLockTerms.swift`, lockTermsSource],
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
      ios: iosBundleIdentifier === null ? {} : { bundleIdentifier: iosBundleIdentifier },
      modResults: {},
      extra: {
        isProductionBuild: profile === 'production',
        eas: { build: { experimental: { ios: { appExtensions: [] } } } },
      },
    };
    const pluginModule = {
      exports: (input: FileProviderPluginConfig) => input,
    };
    runInNewContext(pluginSource, {
      __dirname: '/mobile/plugins',
      module: pluginModule,
      process: { env: {} },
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
          return contract;
        }
        if (id === './artifact-mirror-contract.json') {
          return ARTIFACT_MIRROR_CONTRACT;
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
      contract: files.get(join(targetDirectory, 'ArtifactMirrorContract.swift')),
      appExtensions: result.extra?.eas?.build?.experimental?.ios?.appExtensions ?? [],
      files,
    };
  }

  it('derives the extension bundle identifier from config.ios.bundleIdentifier', async () => {
    const alternate = { ...IOS_APP_CONTRACT, bundleIdentifier: 'com.example.alternate' };
    const { appExtensions } = await applyFileProviderPlugin(
      'development',
      alternate,
      'com.example.configured'
    );
    expect(appExtensions).toEqual([
      expect.objectContaining({
        targetName: TARGET_NAME,
        bundleIdentifier: `com.example.configured.${TARGET_NAME}`,
      }),
    ]);
  });

  it('fails prebuild when config.ios.bundleIdentifier is missing', async () => {
    await expect(applyFileProviderPlugin('development', IOS_APP_CONTRACT, null)).rejects.toThrow(
      /ios\.bundleIdentifier is required/
    );
  });

  it('copies the shared lock terms source into the extension target', async () => {
    const { files } = await applyFileProviderPlugin('development');
    expect(files.get(join('/project/ios/ArtifactsFileProvider', 'ArtifactLockTerms.swift'))).toBe(
      lockTermsSource
    );
  });

  it('creates the target once and registers newly added sources on non-clean prebuilds', () => {
    const targets = new Map<string, object>();
    const nativeTargets: Record<string, object> = {};
    const helpers = Object.fromEntries(XCODE_HELPERS.map(name => [name, vi.fn()]));
    helpers.addToPbxNativeTargetSection?.mockImplementation(
      (_project: object, options: { targetUuid: string; targetName: string }) => {
        // Like the real pbxproj section, the target body carries no uuid;
        // `pbxTargetByName` returns that body, not the wrapper below.
        const nativeTarget = {
          name: options.targetName,
          buildConfigurationList: 'config-list-uuid',
        };
        targets.set(options.targetName, nativeTarget);
        nativeTargets[options.targetUuid] = nativeTarget;
        return { uuid: options.targetUuid };
      }
    );
    const fileRefs: Record<string, object> = {};
    const buildSettings: Record<string, string> = {
      PRODUCT_BUNDLE_IDENTIFIER: '"com.example.stale.ArtifactsFileProvider"',
    };
    const addSourceFile = vi.fn((filePath: string) => {
      const fileName = filePath.split('/').at(-1) ?? filePath;
      fileRefs[fileName] = { isa: 'PBXFileReference', path: fileName };
    });
    const config = {
      ios: { bundleIdentifier: 'com.kilocode.kiloapp' },
      modResults: {
        pbxTargetByName: (name: string) => targets.get(name),
        pbxNativeTargetSection: () => nativeTargets,
        generateUuid: vi.fn(() => 'target-uuid'),
        hash: {
          project: {
            objects: {
              PBXFileReference: fileRefs,
              PBXGroup: {
                'group-uuid': { name: '"ArtifactsFileProvider"', path: '"ArtifactsFileProvider"' },
              },
              XCConfigurationList: {
                'config-list-uuid': { buildConfigurations: [{ value: 'debug-config' }] },
              },
              XCBuildConfiguration: {
                'debug-config': { buildSettings },
              },
            },
          },
        },
        addSourceFile,
      },
    };
    type Config = typeof config;
    const pluginModule = { exports: (input: Config) => input };
    runInNewContext(pluginSource, {
      __dirname: '/mobile/plugins',
      module: pluginModule,
      // The plugin reads the production gate from the evaluated config; a
      // config without `extra.isProductionBuild` is non-production.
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
        if (id === './artifact-mirror-contract.json') {
          return ARTIFACT_MIRROR_CONTRACT;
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
    const buildPhasesOptions = helpers.addBuildPhases?.mock.calls[0]?.[1] as {
      widgetFiles: string[];
    };
    expect(buildPhasesOptions.widgetFiles).toContain('ArtifactLockTerms.swift');
    const pbxGroupOptions = helpers.addPbxGroup?.mock.calls[0]?.[1] as {
      widgetFiles: string[];
    };
    expect(pbxGroupOptions.widgetFiles).toContain('ArtifactLockTerms.swift');

    // A prebuild over a tree generated before the shared lock terms landed
    // already has the target and its extension source, but not the shared file.
    fileRefs['ArtifactsFileProviderExtension.swift'] = {
      isa: 'PBXFileReference',
      path: 'ArtifactsFileProviderExtension.swift',
    };
    pluginModule.exports(first);
    for (const helper of Object.values(helpers)) {
      expect(helper).toHaveBeenCalledOnce();
    }
    expect(addSourceFile).toHaveBeenCalledOnce();
    expect(addSourceFile).toHaveBeenCalledWith(
      'ArtifactLockTerms.swift',
      { target: 'target-uuid' },
      'group-uuid'
    );
    expect(buildSettings.PRODUCT_BUNDLE_IDENTIFIER).toBe(
      '"com.kilocode.kiloapp.ArtifactsFileProvider"'
    );
    expect(config.modResults.generateUuid).toHaveBeenCalledOnce();

    // Once registered, another non-clean prebuild leaves the source list alone.
    pluginModule.exports(first);
    expect(addSourceFile).toHaveBeenCalledOnce();
  });

  it('targets the extension the plist and the entitlements describe', () => {
    expect(targetName).toBe(TARGET_NAME);
    // The extension bundle id is the app's plus the target name, which is what
    // EAS signs and what the product bundle identifier build setting holds.
    expect(pluginSource).toContain('function resolveBundleIdentifier(config)');
    expect(pluginSource).toMatch(
      /return `\$\{config\.ios\.bundleIdentifier\}\.\$\{TARGET_NAME\}`;/
    );
    expect(EXTENSION_BUNDLE_IDENTIFIER).toBe(`${IOS_APP_CONTRACT.bundleIdentifier}.${targetName}`);
    expect(pluginSource).not.toContain(`'${EXTENSION_BUNDLE_IDENTIFIER}'`);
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

  it('generates the checked-in Swift contract from the shared JSON during prebuild', async () => {
    const development = await applyFileProviderPlugin('development');
    expect(development.contract).toBe(contractSource);
    expect(contractSource).toContain('enum ArtifactMirrorContract {');
    expect(contractSource).toContain(
      `static let directoryName = ${JSON.stringify(ARTIFACT_MIRROR_CONTRACT.mirrorDirectoryName)}`
    );
    expect(contractSource).toContain(
      `static let sessionsDirectoryName = ${JSON.stringify(ARTIFACT_MIRROR_CONTRACT.sessionsDirectoryName)}`
    );
    expect(contractSource).toContain(
      `static let manifestFileName = ${JSON.stringify(ARTIFACT_MIRROR_CONTRACT.manifestFileName)}`
    );
    expect(contractSource).toContain(
      `static let supportedManifestVersion = ${ARTIFACT_MIRROR_CONTRACT.manifestVersion}`
    );
    expect(contractSource).toContain('enum ManifestKey: String, CodingKey {');
    for (const [key, value] of Object.entries(ARTIFACT_MIRROR_CONTRACT.manifestKeys)) {
      expect(contractSource).toContain(`case ${key} = ${JSON.stringify(value)}`);
    }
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
    expect(pluginSource).toContain('bundleIdentifier: resolveBundleIdentifier(config)');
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
    expect(providerBridgeSource).toContain('setArtifactsProviderFenced');
    expect(providerBridgeSource).toContain('isArtifactsProviderFenced');
    expect(providerModuleSource).toContain('Function("registerArtifactsProviderDomain")');
    expect(providerModuleSource).toContain('Function("notifyArtifactsChanged")');
    expect(providerModuleSource).toContain('Function("setArtifactsProviderLock")');
    expect(providerModuleSource).toContain('Function("setArtifactsProviderVisible")');
    expect(providerModuleSource).toContain('Function("setArtifactsProviderFenced")');
    expect(providerModuleSource).toContain('Function("isArtifactsProviderFenced")');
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

    const setFencedBody = providerModuleBody('private func setFenced(_ fenced: Bool) {');
    expect(setFencedBody).toContain('ArtifactLockTerms.clearFencedKey');
    expect(setFencedBody).toContain('if previous != fenced {');
    expect(setFencedBody).toContain('notifyArtifactsChanged()');
    const isFencedBody = providerModuleBody('private func isFenced() -> Bool {');
    expect(isFencedBody).toContain('ArtifactLockTerms.clearFencedKey');
    expect(isFencedBody).toContain('stateLock.lock()');
    expect(isFencedBody).toContain('defer { stateLock.unlock() }');

    const lockBody = providerModuleBody(
      'private func setLock(enabled: Bool, intervalMs: Double) {'
    );
    expect(lockBody).toContain('ArtifactLockTerms.normalizedIntervalMs(intervalMs)');
    expect(lockBody).toContain('defaults.set(enabled, forKey: ArtifactLockTerms.lockEnabledKey)');
    expect(lockBody).toContain(
      'defaults.set(normalized, forKey: ArtifactLockTerms.lockIntervalMsKey)'
    );
    expect(lockBody).toContain('ArtifactLockTerms.clearBackgroundedWindow(in: defaults)');
    expect(lockBody).toContain('ArtifactLockTerms.recordBackgroundedWindow(in: defaults)');
    expect(lockBody).toContain('!ArtifactLockTerms.hasBackgroundedWindow(in: defaults)');
    expect(lockBody).not.toContain('ArtifactLockTerms.nowMs()');
    expect(lockBody).toContain('notifyArtifactsChanged()');
    // Enabling the lock while foreground must not clear an existing window.
    expect(lockBody).toMatch(
      /if !enabled \{\s*ArtifactLockTerms\.clearBackgroundedWindow\(in: defaults\)\s*\} else if !foreground/
    );

    const visibleBody = providerModuleBody('private func setVisible(_ visible: Bool) {');
    expect(visibleBody).toContain('defaults.set(visible, forKey: ArtifactLockTerms.visibleKey)');
    expect(visibleBody).toContain('ArtifactLockTerms.hasBackgroundedWindow(in: defaults)');
    expect(visibleBody).toContain('ArtifactLockTerms.clearBackgroundedWindow(in: defaults)');
    expect(visibleBody).toContain('notifyArtifactsChanged()');

    const backgroundBody = providerModuleBody('private func recordBackgrounded() {');
    expect(backgroundBody).toContain('foreground = false');
    // Re-backgrounding must keep the existing window so an expired lock does
    // not restart and reopen the mirror.
    expect(backgroundBody).toContain('!ArtifactLockTerms.hasBackgroundedWindow(in: defaults)');
    expect(backgroundBody).toMatch(
      /!ArtifactLockTerms\.hasBackgroundedWindow\(in: defaults\)[\s\S]*?ArtifactLockTerms\.recordBackgroundedWindow\(in: defaults\)/
    );
    expect(backgroundBody).not.toContain(
      'Self.sharedDefaults?.set(ArtifactLockTerms.nowMs(), forKey: ArtifactLockTerms.backgroundedAtMsKey)'
    );

    // Foreground return closes only an unexpired window; an expired window
    // stays hidden until the app reports unlocked visibility.
    const foregroundBody = providerModuleBody('private func onForeground() {');
    expect(foregroundBody).toContain('foreground = true');
    expect(foregroundBody).toContain('if !enabled');
    expect(foregroundBody).toContain('backgroundedAtMonotonicMs:');
    expect(foregroundBody).toContain('backgroundedBootId:');
    expect(foregroundBody).toContain('backgroundedBootIdKey');
    expect(foregroundBody).toContain('!ArtifactLockTerms.isGracePeriodExpired(');
    expect(foregroundBody).toContain('ArtifactLockTerms.clearBackgroundedWindow(in: defaults)');
    expect(foregroundBody).toMatch(
      /else \{[\s\S]*?defaults\.set\(false, forKey: ArtifactLockTerms\.visibleKey\)/
    );
    expect(foregroundBody).not.toContain(
      'defaults.set(true, forKey: ArtifactLockTerms.visibleKey)'
    );
    for (const body of [
      lockBody,
      visibleBody,
      backgroundBody,
      foregroundBody,
      providerModuleBody('private func resetVisible() {'),
    ]) {
      expect(body).not.toContain('clearFencedKey');
    }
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

/** One `... {` header's body, matched by brace depth so a clause is read from the function it belongs to. */
function swiftFunctionBodyIn(source: string, sourceName: string, signature: string): string {
  return swiftBlockBodyIn(source, sourceName, signature);
}

function swiftFunctionBody(signature: string): string {
  return swiftFunctionBodyIn(extensionSource, `${TARGET_NAME}Extension.swift`, signature);
}

function coreFunctionBody(signature: string): string {
  return swiftFunctionBodyIn(coreSource, 'ArtifactMirrorCore.swift', signature);
}

function providerModuleBody(signature: string): string {
  return swiftFunctionBodyIn(providerModuleSource, 'ArtifactsProviderModule.swift', signature);
}

const sessionItemsBody = coreFunctionBody(
  'func sessionItems(sessionId: String) -> [ArtifactMirrorFileItem] {'
);
const snapshotBody = coreFunctionBody(
  'private func snapshot(now: Date) -> ArtifactManifestSnapshot? {'
);
const fetchContentsBody = swiftFunctionBody(
  'func fetchContents(\n    for itemIdentifier: NSFileProviderItemIdentifier,\n    version requestedVersion: NSFileProviderItemVersion?,'
);

describe('artifacts File Provider mirror core wiring', () => {
  it('keeps the production App Lock probe and root injection in the extension', () => {
    const productionBody = swiftFunctionBody('static func production() -> ArtifactMirror {');
    expect(productionBody).toContain('ArtifactLockState.isWithheld(now: $0)');
    expect(productionBody).toContain('productionRootURL()');
    const rootBody = swiftFunctionBody('static func productionRootURL() -> URL? {');
    expect(rootBody).toContain('forSecurityApplicationGroupIdentifier: appGroupIdentifier');
    expect(rootBody).toContain('appendingPathComponent(directoryName, isDirectory: true)');
  });

  it('probes App Lock before reading the manifest and fails closed', () => {
    const probe = coreFunctionBody('private func probeLock(now: Date) -> Bool {');
    expect(probe).toContain('workObserver?(.lockProbe)');
    expect(probe).toContain('if isWithheld(now) {');
    expect(probe).toContain('invalidateCache()');
    expect(probe).toContain('return false');
    expect(snapshotBody.indexOf('guard probeLock(now: now) else {')).toBeGreaterThan(-1);
    expect(snapshotBody.indexOf('guard probeLock(now: now) else {')).toBeLessThan(
      snapshotBody.indexOf('resolveRoot()')
    );
    expect(snapshotBody).toContain('guard probeLock(now: publishNow) else {');
    expect(snapshotBody).toContain('invalidationGeneration != generationForLoad');
    expect(snapshotBody).toContain('ticket < lastPublishedTicket');
  });

  it('reads, decodes and indexes the manifest outside the lock and publishes once', () => {
    const readIndex = snapshotBody.indexOf('manifestDataLoader(manifestURL)');
    const decodeIndex = snapshotBody.indexOf('JSONDecoder().decode(ArtifactManifest.self');
    const indexIndex = snapshotBody.indexOf('ArtifactManifestSnapshot(');
    const publishLock = snapshotBody.lastIndexOf('lock.lock()');
    expect(readIndex).toBeGreaterThan(-1);
    expect(decodeIndex).toBeGreaterThan(readIndex);
    expect(indexIndex).toBeGreaterThan(decodeIndex);
    expect(publishLock).toBeGreaterThan(indexIndex);
    const decodeSites = [
      ...coreSource.matchAll(/JSONDecoder\(\)\.decode\(\s*ArtifactManifest\.self/gu),
    ];
    expect(decodeSites).toHaveLength(1);
    expect(coreSource).toContain('static let snapshotCacheTTL: TimeInterval =');
    expect(coreSource).toContain('static let maxCachedSessions = 64');
    expect(coreSource).toContain('static let filenameCacheTTL: TimeInterval = 5 * 60');
    expect(coreSource).toContain('private var cachedSnapshot: ArtifactManifestSnapshot?');
    expect(coreSource).toContain('private var filenameCache: [String: FilenameCacheEntry]');
    const fileItemBody = coreFunctionBody(
      'func fileItem(sessionId: String, fileId: String) -> ArtifactMirrorFileItem? {'
    );
    expect(fileItemBody).toContain('indexed.fileIndex(id: fileId)');
    expect(sessionItemsBody).toContain('collectSessionMetadata(in: $0)');
    expect(sessionItemsBody).toContain('bulkMetadata[file.id]');
  });

  it('schedules staging sweeps outside fetch setup and removes the root on teardown', () => {
    const stageBody = coreFunctionBody('func stage(source: URL, filename: String) throws -> URL {');
    expect(stageBody).toContain('activeDirectories.insert(directoryName)');
    expect(stageBody).toContain('scheduleSweep()');
    expect(stageBody.indexOf('scheduleSweep()')).toBeLessThan(
      stageBody.indexOf('copyItem(source, destination)')
    );
    expect(coreSource).toContain('static let stagedCopyLifetime: TimeInterval = 15 * 60');
    const sweepBody = coreFunctionBody(
      'private func performSweep(generation sweepGeneration: UInt64) {'
    );
    expect(sweepBody).toContain('isActive || !generationStillCurrent');
    expect(sweepBody).toContain('created < cutoff');
    expect(coreSource).toContain('try? fileManager.removeItem(at: root)');
    const invalidateBody = swiftFunctionBody('func invalidate() {');
    expect(invalidateBody).toContain('mirror.invalidateCache()');
    expect(invalidateBody).toContain('Self.staging.removeAll()');
  });
});

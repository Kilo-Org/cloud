const fs = require('fs');
const path = require('path');
const plist = require('@expo/plist').default;

const { withDangerousMod, withXcodeProject } = require('expo/config-plugins');
const { addBuildPhases } = require('expo-widgets/plugin/build/ios/xcode/addBuildPhases');
const { addPbxGroup } = require('expo-widgets/plugin/build/ios/xcode/addPbxGroup');
const { addProductFile } = require('expo-widgets/plugin/build/ios/xcode/addProductFile');
const { addTargetDependency } = require('expo-widgets/plugin/build/ios/xcode/addTargetDependency');
const {
  addToPbxNativeTargetSection,
} = require('expo-widgets/plugin/build/ios/xcode/addToPbxNativeTargetSection');
const {
  addToPbxProjectSection,
} = require('expo-widgets/plugin/build/ios/xcode/addToPbxProjectSection');
const {
  addXCConfigurationList,
} = require('expo-widgets/plugin/build/ios/xcode/addXCConfigurationList');

// Adds the read-only File Provider extension target that serves the artifact
// mirror to the iOS Files app.
//
// iOS-only by capability, not by scope: `com.apple.fileprovider-nonui` is an
// out-of-process app extension that only an Xcode target can produce. Android
// has no File Provider equivalent, so it serves the same mirror in-process from
// `context.filesDir` through the module's DocumentsProvider
// (`modules/artifacts-provider/android/`) and needs no prebuild plugin. The
// feature's one runtime `Platform.OS` branch, in
// `src/lib/artifacts/artifact-mirror-paths.ts`, records the same split.
//
// iOS has no in-process file provider: the Files app talks to that separate
// extension process, and an extension can only reach an app group container.
// The extension's source lives in
// `apps/mobile/targets/ArtifactsFileProvider/` (the app-side domain lives in
// `modules/artifacts-provider/ios/`), and this plugin composes its Xcode target
// with the same helpers expo-widgets uses for `ExpoWidgetsTarget`
// (`expo-widgets/plugin/build/ios/xcode/`, composed by
// `.../ios/withIosWidgets.js`) rather than re-implementing pbxproj surgery.
//
// Read-only is the contract: the extension refuses every write entry point and
// its items declare no writing, deleting or renaming capability, so nothing
// here adds a write phase or a write capability.
const TARGET_NAME = 'ArtifactsFileProvider';
const IOS_APP_CONTRACT = require('./ios-app-contract.json');
const ARTIFACT_MIRROR_CONTRACT = require('./artifact-mirror-contract.json');
const bundleIdentifierFor = config =>
  `${config.ios?.bundleIdentifier ?? IOS_APP_CONTRACT.bundleIdentifier}.${TARGET_NAME}`;
// The group the app already carries (expo-widgets' withAppGroupEntitlements) and
// the one `src/lib/artifacts/artifact-mirror-paths.ts` mirrors into.
const APP_GROUP_IDENTIFIER = IOS_APP_CONTRACT.appGroupIdentifier;
const FILE_PROVIDER_TESTING_MODE_ENTITLEMENT = IOS_APP_CONTRACT.fileProviderTestingModeEntitlement;
const FILE_PROVIDER_TESTING_INFO_PLIST_KEY = IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey;
const isProductionBuild = config => config.extra?.isProductionBuild === true;
const unquote = value => String(value ?? '').replaceAll('"', '');

const SOURCE_DIRECTORY = path.join(__dirname, '..', 'targets', TARGET_NAME);
const CONTRACT_FILE = 'ArtifactMirrorContract.swift';

function generateArtifactMirrorContractSwift(contract = ARTIFACT_MIRROR_CONTRACT) {
  const { manifestKeys } = contract;
  return [
    'import Foundation',
    '',
    '/// Generated from plugins/artifact-mirror-contract.json by withArtifactFileProvider.js.',
    '/// Keep the checked-in copy in sync; prebuild rewrites the extension copy.',
    'enum ArtifactMirrorContract {',
    `  static let directoryName = ${JSON.stringify(contract.mirrorDirectoryName)}`,
    `  static let sessionsDirectoryName = ${JSON.stringify(contract.sessionsDirectoryName)}`,
    `  static let manifestFileName = ${JSON.stringify(contract.manifestFileName)}`,
    `  static let supportedManifestVersion = ${contract.manifestVersion}`,
    '',
    '  enum ManifestKey: String, CodingKey {',
    ...Object.entries(manifestKeys).map(
      ([name, value]) => `    case ${name} = ${JSON.stringify(value)}`
    ),
    '  }',
    '}',
    '',
  ].join('\n');
}

// The shared lock terms live with the app module, whose CocoaPod compiles
// them; the extension target gets its own copy alongside its committed files.
const SHARED_SOURCE_DIRECTORY = path.join(__dirname, '..', 'modules', 'artifacts-provider', 'ios');
const SHARED_SWIFT_FILES = ['ArtifactLockTerms.swift'];

/** Every file the extension compiles, copied into the project at prebuild. */
function sourceFiles() {
  const names = fs
    .readdirSync(SOURCE_DIRECTORY)
    .filter(name => !name.startsWith('.'))
    .sort();
  if (names.length === 0) {
    throw new Error(`withArtifactFileProvider: ${SOURCE_DIRECTORY} holds no extension files`);
  }
  return [
    ...names.map(name => ({ name, sourcePath: path.join(SOURCE_DIRECTORY, name) })),
    ...SHARED_SWIFT_FILES.map(name => ({
      name,
      sourcePath: path.join(SHARED_SOURCE_DIRECTORY, name),
    })),
  ];
}

function sourceFileNames() {
  return sourceFiles().map(file => file.name);
}

// Mods run in reverse registration order, so the copy below happens before the
// target mod only for the Xcode project file; both only need the files to be in
// place when the build starts, which the copy guarantees.
function withFileProviderSourceFiles(config) {
  return withDangerousMod(config, [
    'ios',
    async modConfig => {
      const targetDirectory = path.join(modConfig.modRequest.platformProjectRoot, TARGET_NAME);
      fs.mkdirSync(targetDirectory, { recursive: true });
      for (const file of sourceFiles()) {
        fs.copyFileSync(file.sourcePath, path.join(targetDirectory, file.name));
      }
      fs.writeFileSync(
        path.join(targetDirectory, CONTRACT_FILE),
        generateArtifactMirrorContractSwift()
      );
      // Apple does not grant the testing-mode capability on distribution
      // profiles, so production builds never emit it. Both the extension's
      // entitlements and its Info.plist are regenerated from the shared
      // contract rather than patched as text.
      const entitlementsPath = path.join(targetDirectory, `${TARGET_NAME}.entitlements`);
      const entitlements = plist.parse(fs.readFileSync(entitlementsPath, 'utf8'));
      entitlements['com.apple.security.application-groups'] = [APP_GROUP_IDENTIFIER];
      if (isProductionBuild(config)) {
        delete entitlements[FILE_PROVIDER_TESTING_MODE_ENTITLEMENT];
      } else {
        entitlements[FILE_PROVIDER_TESTING_MODE_ENTITLEMENT] = true;
      }
      fs.writeFileSync(entitlementsPath, plist.build(entitlements));

      const infoPath = path.join(targetDirectory, 'Info.plist');
      const info = plist.parse(fs.readFileSync(infoPath, 'utf8'));
      info.NSExtension = {
        ...(info.NSExtension ?? {}),
        NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER,
      };
      if (isProductionBuild(config)) {
        delete info[FILE_PROVIDER_TESTING_INFO_PLIST_KEY];
      }
      fs.writeFileSync(infoPath, plist.build(info));
      return modConfig;
    },
  ]);
}

function projectHasSourceFile(xcodeProject, fileName) {
  const fileRefs = xcodeProject.hash?.project?.objects?.PBXFileReference ?? {};
  return Object.values(fileRefs).some(ref => {
    if (!ref || typeof ref !== 'object' || ref.isa !== 'PBXFileReference') {
      return false;
    }
    const refPath = typeof ref.path === 'string' ? ref.path : '';
    return ref.basename === fileName || refPath === fileName || refPath.endsWith(`/${fileName}`);
  });
}

function withFileProviderTarget(config) {
  return withXcodeProject(config, projectConfig => {
    const xcodeProject = projectConfig.modResults;
    const existingTarget = xcodeProject.pbxTargetByName(TARGET_NAME);
    if (existingTarget) {
      // `pbxTargetByName` returns the target body, which carries no uuid; match
      // the native target section instead.
      const targets = xcodeProject.pbxNativeTargetSection();
      const targetUuid = Object.keys(targets).find(
        key => !key.endsWith('_comment') && unquote(targets[key].name) === TARGET_NAME
      );
      if (!targetUuid) {
        throw new Error(`withArtifactFileProvider: no ${TARGET_NAME} target in the Xcode project`);
      }
      // Keep the Xcode target's signing identity in step with the app's bundle
      // identifier on non-clean prebuilds, just like the EAS entry below.
      const target = xcodeProject.pbxNativeTargetSection()[targetUuid];
      const configurationListUuid = target?.buildConfigurationList;
      const configurationList =
        xcodeProject.pbxXCConfigurationList?.()[configurationListUuid] ??
        xcodeProject.hash?.project?.objects?.XCConfigurationList?.[configurationListUuid];
      if (!configurationList) {
        throw new Error(
          `withArtifactFileProvider: no build configuration list for ${TARGET_NAME} in the Xcode project`
        );
      }
      const buildConfigurations =
        xcodeProject.pbxXCBuildConfigurationSection?.() ??
        xcodeProject.hash?.project?.objects?.XCBuildConfiguration ??
        {};
      const desiredBundleIdentifier = bundleIdentifierFor(projectConfig);
      for (const { value: configurationUuid } of configurationList.buildConfigurations) {
        const buildConfiguration = buildConfigurations[configurationUuid];
        if (!buildConfiguration?.buildSettings) {
          continue;
        }
        const current = buildConfiguration.buildSettings.PRODUCT_BUNDLE_IDENTIFIER;
        if (unquote(current) !== desiredBundleIdentifier) {
          const quoted = typeof current === 'string' && current.includes('"');
          buildConfiguration.buildSettings.PRODUCT_BUNDLE_IDENTIFIER = quoted
            ? `"${desiredBundleIdentifier}"`
            : desiredBundleIdentifier;
        }
      }
      const groups = xcodeProject.hash.project.objects.PBXGroup;
      const groupKey = Object.keys(groups).find(
        key =>
          !key.endsWith('_comment') &&
          unquote(groups[key].name) === TARGET_NAME &&
          unquote(groups[key].path) === TARGET_NAME
      );
      if (!groupKey) {
        throw new Error(`withArtifactFileProvider: no ${TARGET_NAME} group in the Xcode project`);
      }
      // Prebuild can run over a tree a previous pass already extended. Add any
      // source files introduced after that pass so the target compiles without
      // requiring a clean prebuild.
      for (const fileName of sourceFileNames().filter(name => name.endsWith('.swift'))) {
        if (!projectHasSourceFile(xcodeProject, fileName)) {
          // The group already carries the target directory as its path, so
          // the reference path is the basename, as in the creation path.
          xcodeProject.addSourceFile(fileName, { target: targetUuid }, groupKey);
        }
      }
      return projectConfig;
    }
    const groupName = 'Embed Foundation Extensions';
    const marketingVersion = projectConfig.ios?.version ?? projectConfig.version ?? '1.0';
    const currentProjectVersion = projectConfig.ios?.buildNumber ?? '1';
    const deploymentTarget = projectConfig.ios?.deploymentTarget ?? '16.4';

    const xCConfigurationList = addXCConfigurationList(xcodeProject, {
      targetName: TARGET_NAME,
      bundleIdentifier: bundleIdentifierFor(projectConfig),
      deploymentTarget,
      appleTeamId: projectConfig.ios?.appleTeamId,
      marketingVersion,
      currentProjectVersion,
    });
    const productFile = addProductFile(xcodeProject, { targetName: TARGET_NAME, groupName });
    const target = addToPbxNativeTargetSection(xcodeProject, {
      targetName: TARGET_NAME,
      targetUuid: xcodeProject.generateUuid(),
      productFile,
      xCConfigurationList,
    });
    addToPbxProjectSection(xcodeProject, target);
    addTargetDependency(xcodeProject, target);

    // The group is created with the target directory as its path, so its files
    // are named by their basename, exactly as expo-widgets passes the widget
    // files (relative to the target directory) to the same helpers.
    const relativePaths = sourceFileNames();
    addBuildPhases(xcodeProject, {
      targetUuid: target.uuid,
      groupName,
      productFile,
      widgetFiles: relativePaths.filter(file => file.endsWith('.swift')),
      resourceFileRefs: [],
    });
    addPbxGroup(xcodeProject, { targetName: TARGET_NAME, widgetFiles: relativePaths });
    return projectConfig;
  });
}

// The extension links no pods: FileProvider, UniformTypeIdentifiers and
// Foundation are system frameworks, and pulling React Native or the Expo
// modules into a non-UI extension would only slow its launch. The target still
// gets its own Pods integration so CocoaPods configures it alongside the app.
const podfileFileProviderLinking = () => `
target "${TARGET_NAME}" do
    use_frameworks! :linkage => podfile_properties['ios.useFrameworks'].to_sym if podfile_properties['ios.useFrameworks']
    use_frameworks! :linkage => ENV['USE_FRAMEWORKS'].to_sym if ENV['USE_FRAMEWORKS']
end
`;

function withFileProviderPodsLinking(config) {
  return withDangerousMod(config, [
    'ios',
    async modConfig => {
      const podfilePath = path.join(modConfig.modRequest.platformProjectRoot, 'Podfile');
      const podfileContents = fs.readFileSync(podfilePath, 'utf8');
      if (podfileContents.includes(`target "${TARGET_NAME}" do`)) {
        return modConfig;
      }
      fs.writeFileSync(podfilePath, `${podfileContents}${podfileFileProviderLinking()}`, 'utf8');
      return modConfig;
    },
  ]);
}

// EAS builds the extension as its own provisioning profile; the entry tells EAS
// which target to sign and which app group it carries. Same shape as
// expo-widgets' `withEasConfig`.
function withFileProviderEasConfig(config) {
  const appExtensions = config.extra?.eas?.build?.experimental?.ios?.appExtensions ?? [];
  if (appExtensions.some(extension => extension.targetName === TARGET_NAME)) {
    return config;
  }
  return {
    ...config,
    extra: {
      ...config.extra,
      eas: {
        ...config.extra?.eas,
        build: {
          ...config.extra?.eas?.build,
          experimental: {
            ...config.extra?.eas?.build?.experimental,
            ios: {
              ...config.extra?.eas?.build?.experimental?.ios,
              appExtensions: [
                ...appExtensions,
                {
                  targetName: TARGET_NAME,
                  bundleIdentifier: bundleIdentifierFor(config),
                  entitlements: {
                    'com.apple.security.application-groups': [APP_GROUP_IDENTIFIER],
                    ...(isProductionBuild(config)
                      ? {}
                      : {
                          // Dev-only: pairs with the domain's testingModes so
                          // the Files app opens the location on development
                          // builds.
                          [FILE_PROVIDER_TESTING_MODE_ENTITLEMENT]: true,
                        }),
                  },
                },
              ],
            },
          },
        },
      },
    },
  };
}

module.exports = function withArtifactFileProvider(config) {
  return withFileProviderEasConfig(
    withFileProviderPodsLinking(withFileProviderSourceFiles(withFileProviderTarget(config)))
  );
};

module.exports.generateArtifactMirrorContractSwift = generateArtifactMirrorContractSwift;

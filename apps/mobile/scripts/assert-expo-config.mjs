import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createContractFailures } from './contract-failures.mjs';

import { ENV_KEYS } from '../src/lib/env-keys.js';
import {
  ANDROID_DEFAULT_NOTIFICATION_CHANNEL,
  CREATED_ANDROID_NOTIFICATION_CHANNEL_IDS,
  SILENT_ANDROID_NOTIFICATION_CHANNEL_IDS,
} from '../src/lib/android-notification-channels.js';
import { ANDROID_PACKAGE_NAME } from '../src/lib/android-app-identity.js';
import { APP_HOST } from '../src/lib/url-contract.js';
import IOS_APP_CONTRACT from '../plugins/ios-app-contract.json' with { type: 'json' };
import EAS_PROJECT from '../../../packages/env-config/src/eas-project.json' with { type: 'json' };
import {
  SPLASH_BACKGROUND_COLOR,
  SPLASH_LOGO_IMAGE,
  SPLASH_LOGO_SIZE,
} from '../src/lib/splash-branding.js';
import { PERMISSION_PROMPT_PLIST_KEYS } from '../src/i18n/permission-prompt-locales.ts';

// Contract values mirrored from app.config.ts (bundle id, package, scheme,
// orientation, associated domain, blocked and requested permissions, and
// Sentry plugin). ENV_KEYS is imported live from src/lib/env-keys.js, the
// silent and created channel lists from
// src/lib/android-notification-channels.js, and the splash branding from
// src/lib/splash-branding.js. The script runs the full evaluated config, so
// these must match the resolved build-time output, not the raw app.config.ts
// source.
const BUNDLE_IDENTIFIER = IOS_APP_CONTRACT.bundleIdentifier;
const EAS_PROJECT_ID = EAS_PROJECT.projectId.join('-');
const LEGACY_SCHEME = 'kiloapp';
const UTS_CALLBACK_SCHEME = 'com.kilocode.kiloapp';
// The one host this app claims on the web. The universal-link claim, the
// passkey relying-party claim and the Expo Head origin below derive from the
// shared APP_HOST constant, so the forms cannot name different hosts.
const ASSOCIATED_DOMAIN = `applinks:${APP_HOST}`;
// The passkey relying-party claim on iOS. The claim is split by platform: iOS
// carries its half here (the Associated Domains entitlement the platform
// authenticator reads), Android carries its half in the served Digital Asset
// Links file, whose `delegate_permission/common.get_login_creds` relation
// apps/web/src/lib/app-site-association.test.ts pins. Both halves name the one
// relying-party host, app.kilo.ai.
const PASSKEY_ASSOCIATED_DOMAIN = `webcredentials:${APP_HOST}`;
// Expo Head's handoff origin (extra.router.headOrigin). It is the origin of
// ASSOCIATED_DOMAIN above: the session link the app advertises and the
// universal link the app claims have to be the same URL.
const HEAD_ORIGIN = `https://${APP_HOST}`;
// Time Sensitive Notifications capability: the iOS half of the needs-input
// raise's `interruptionLevel: 'timeSensitive'` break-through contract.
const TIME_SENSITIVE_ENTITLEMENT = 'com.apple.developer.usernotifications.time-sensitive';
// App Store Connect export compliance: modules/kilo-ssh ships non-exempt
// encryption (SSH transport ciphers and the age export format), so the flag
// must be present and true in every build profile.
const NON_EXEMPT_ENCRYPTION_KEY = 'ITSAppUsesNonExemptEncryption';
// Apple's Documents file-sharing keys. Enabling either exposes the whole iOS
// Documents directory read-write in Files and Finder, where the app keeps its
// SQLCipher database and downloaded GGUF models. Neither may be enabled.
const IOS_DOCUMENTS_SHARING_KEYS = ['UIFileSharingEnabled', 'LSSupportsOpeningDocumentsInPlace'];
const BLOCKED_PERMISSIONS = [
  'android.permission.READ_MEDIA_IMAGES',
  'android.permission.READ_MEDIA_VIDEO',
  'android.permission.READ_MEDIA_AUDIO',
];
// Permissions the app itself must request. Android only offers the Do Not
// Disturb access grant (Settings > Special app access) to an app declaring this
// normal-protection marker, and without that grant AOSP resets a channel's
// app-requested `bypassDnd` to false. Checked as a subset: plugins add their own
// permissions (RECORD_AUDIO, USE_BIOMETRIC, USE_FINGERPRINT, ACCESS_COARSE/
// FINE_LOCATION, AD_ID), so the evaluated array is never exactly this list.
const REQUESTED_PERMISSIONS = ['android.permission.ACCESS_NOTIFICATION_POLICY'];
const SENTRY_PLUGIN = '@sentry/react-native/expo';
const BUILD_PROPERTIES_PLUGIN = 'expo-build-properties';
const NOTIFICATIONS_PLUGIN = 'expo-notifications';
// The Android fallback channel Firebase uses when an FCM message omits
// `channel_id`, imported from src/lib/android-notification-channels.js: it must
// be a sounding channel the app creates, never the silent progress channel.
// expo-task-manager instantiates its headless app loader by name from
// AndroidManifest metadata. R8 does not keep it (its `@DoNotStrip` is on the
// constructor, not the class), so without this rule a minified release removes
// the class and a background FCM data message crashes TaskService.executeTask.
const HEADLESS_APP_LOADER_KEEP_RULE =
  '-keep class expo.modules.adapters.react.apploader.RNHeadlessAppLoader { <init>(); }';
// One entry configures Expo's native splash on both platforms. Its internal
// Android backing-surface adapter is a documented native capability exception,
// not a separate launch lifecycle. The wrapper owns the mod ordering.
const BRANDED_SPLASH_PLUGIN = './plugins/withBrandedSplash';
// The native plugin registrations this app cannot ship without, in the order
// they are checked. Each reason names the failure the registration prevents.
const REQUIRED_PLUGINS = [
  {
    name: SENTRY_PLUGIN,
    reason:
      'Without it the app has no Sentry native integration, so crash reports and symbol upload never register.',
  },
  {
    name: './plugins/withAndroidRotationSurface',
    reason:
      "The rotation surface plugin pins the Android window background to the theme background; without it a rotation paints the AppCompat DayNight default until React's first frame lands in the new orientation.",
  },
  {
    name: './plugins/withAndroidManifestFix',
    reason:
      "The manifest fix plugin writes the native alert title override (plus the backup rules and optional hardware features); without it React Native's bundled `viewStart` title layout returns and the Arabic discard confirm's title no longer shares its message's start edge.",
  },
  {
    name: './plugins/withAndroidAlertDialogButtonCase',
    reason:
      "Android alert-dialog actions must render in the app's sentence case: the AppCompat button bar draws them ALL-CAPS, which contradicts the app's copy (DESIGN.md:350). The plugin re-cases them from the activity theme.",
  },
  {
    name: './plugins/withAndroidAlertDialogTheme',
    reason:
      "The alert dialog theme repaints AppCompat's stock dialog surface and accent with the app's own tokens; without it the sign-out confirmation (and every other Alert.alert) is the DayNight default grey/teal.",
  },
  {
    name: './plugins/withArtifactFileProvider',
    reason:
      'The iOS File Provider extension target and the Pods integration behind it are created by this plugin alone; without it the Files-app location has no extension to serve it.',
  },
  {
    name: './plugins/withAppIntentLocalizations',
    reason:
      "The app target's one `Localizable.strings` (the App Intent copy plus the appended Focus-filter catalog) is written by this plugin; without it the Shortcuts actions and the Focus filter stay English on a localized device.",
  },
];
// The developer menu is not the product. On iOS `DevMenuManager` auto-shows it
// over the app at launch while onboarding is unfinished or EXDevMenuShowsAtLaunch
// is set, and its SwiftUI icons carry raw SF Symbol names as accessibility labels
// (`chevron.left.chevron.right` on "Open DevTools", `gearshape.fill` on the
// floating tool button), so a scene dump of the product screen under it reads
// them aloud as-is. These options keep it off the product screens; a developer
// still opens it with Ctrl + d or a shake. Mirrored from
// src/lib/dev-client-plugin.js -- asserted on the EVALUATED config, because a
// config that stopped handing the plugin the options would still evaluate to the
// dev-menu defaults (auto-show on, onboarding on).
const DEV_CLIENT_PLUGIN = 'expo-dev-client';
const DEV_CLIENT_PLUGIN_OPTIONS = {
  toolsButton: false,
  showMenuAtLaunch: false,
  skipOnboarding: true,
};

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');

// The contract set has to be reproducible from the command line alone, so the
// flags are parsed strictly and any deviation is refused: an ignored
// `--profile production` would run the development-only set and still print OK.
// Two exit codes keep the two failures apart for the caller — 2 means the config
// could not be evaluated or read, so no contract was checked; 1 means the checks
// ran and found drift.
const USAGE = 'usage: assert-expo-config.mjs [--config <path>] [--profile <name>]';
const args = {};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 2) {
  const flag = argv[index];
  const value = argv[index + 1];
  if (flag !== '--config' && flag !== '--profile') {
    console.error(`${USAGE}\nunexpected argument: ${flag}`);
    process.exit(2);
  }
  if (value === undefined || value === '' || value.startsWith('--')) {
    console.error(`${USAGE}\n${flag} needs a value`);
    process.exit(2);
  }
  const name = flag.slice(2);
  if (Object.hasOwn(args, name)) {
    console.error(`${USAGE}\n${flag} was given more than once`);
    process.exit(2);
  }
  args[name] = value;
}

// `--profile` selects the contract set; the environment is only the fallback,
// so a release preflight that exports EAS_BUILD_PROFILE keeps its checks while a
// local run can name the set without changing what the config evaluates to.
const profile = args.profile ?? (process.env.EAS_BUILD_PROFILE || null);

// A misspelled profile (`productionn`, `prod`) would select the development set
// and still print OK, which is the failure a strict parse exists to prevent. EAS
// resolves every build profile from eas.json, so that file is the list a name
// has to come from.
if (profile !== null) {
  let buildProfiles;
  try {
    buildProfiles = Object.keys(
      JSON.parse(readFileSync(join(mobileDir, 'eas.json'), 'utf8')).build ?? {}
    );
  } catch (error) {
    console.error(`Failed to read eas.json in ${mobileDir}: ${error.message}`);
    process.exit(2);
  }
  if (!buildProfiles.includes(profile)) {
    console.error(`Unknown profile "${profile}": eas.json defines ${buildProfiles.join(', ')}`);
    process.exit(2);
  }
}

let configPath;
let raw;
if (args.config !== undefined) {
  configPath = resolve(mobileDir, args.config);
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (error) {
    console.error(`Failed to read Expo config ${configPath}: ${error.message}`);
    process.exit(2);
  }
} else {
  try {
    const childEnv = { ...process.env };
    const fromApp = createRequire(join(mobileDir, 'package.json'));
    const fromExpo = createRequire(fromApp.resolve('expo/package.json'));
    const cliPackagePath = fromExpo.resolve('@expo/cli/package.json');
    const cliDir = dirname(cliPackagePath);
    const cliPackage = JSON.parse(readFileSync(cliPackagePath, 'utf8'));
    const cliBin =
      typeof cliPackage.bin === 'string'
        ? cliPackage.bin
        : typeof cliPackage.bin?.expo === 'string'
          ? cliPackage.bin.expo
          : Object.values(cliPackage.bin ?? {}).find(entry => typeof entry === 'string');
    if (typeof cliBin !== 'string') {
      throw new Error('@expo/cli exposes no CLI entry point');
    }
    const { getConfigEnvMode, loadEnvFiles } = fromExpo(join(cliDir, 'build/src/utils/nodeEnv.js'));
    loadEnvFiles(mobileDir, { mode: getConfigEnvMode(), silent: true });
    raw = execFileSync(process.execPath, [join(cliDir, cliBin), 'config', '--json'], {
      cwd: mobileDir,
      encoding: 'utf8',
      env: childEnv,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  } catch (error) {
    console.error(`Failed to run "expo config --json" from ${mobileDir}: ${error.message}`);
    process.exit(2);
  }
}

let config;
try {
  config = JSON.parse(raw);
} catch (error) {
  console.error(
    configPath === undefined
      ? `"expo config --json" returned invalid JSON: ${error.message}`
      : `Expo config ${configPath} is not valid JSON: ${error.message}`
  );
  process.exit(2);
}
// JSON.parse accepts `null`, a number or an array, and the first contract read
// would then throw a TypeError that Node reports as exit 1 — the drift code. A
// document that is not a config object never reached the checks, so it belongs
// with the other exit-2 inputs.
if (typeof config !== 'object' || config === null || Array.isArray(config)) {
  console.error(
    configPath === undefined
      ? '"expo config --json" returned no config object'
      : `Expo config ${configPath} holds no config object`
  );
  process.exit(2);
}

const { check, report } = createContractFailures();

// A document with a malformed nested member (a string or a number where the
// checks read a list) throws while the checks run. It never produced a verdict,
// so it belongs with the exit-2 inputs; Node's default would report it as exit
// 1, the code that means contract drift.
process.on('uncaughtException', error => {
  console.error(`The Expo config could not be checked: ${error.message}`);
  process.exit(2);
});

/** True when `actual` holds exactly the members of `expected`, in any order. */
const sameMembers = (actual, expected) =>
  actual.length === expected.length && expected.every(value => actual.includes(value));

check(
  config.ios?.bundleIdentifier === BUNDLE_IDENTIFIER,
  `ios.bundleIdentifier must be "${BUNDLE_IDENTIFIER}"`
);
check(
  config.android?.package === ANDROID_PACKAGE_NAME,
  `android.package must be "${ANDROID_PACKAGE_NAME}"`
);
check(
  Array.isArray(config.scheme) &&
    config.scheme.length === 2 &&
    config.scheme[0] === LEGACY_SCHEME &&
    config.scheme[1] === UTS_CALLBACK_SCHEME,
  'the scheme must register both schemes, with Kilo links first'
);

// Rotation and resizing contract: all device orientations enabled (portrait +
// both landscapes on iOS, all orientations on Android) and continuous window
// resizing. `UIRequiresFullScreen` is deprecated in iOS 27 and asks only for
// discrete resizing, so the app must not require it; Expo then also emits the
// four iPad orientations that App Store validation needs of a resizable app.
check(config.orientation === 'default', `orientation must be "default"`);
check(
  config.ios?.requireFullScreen !== true,
  'ios.requireFullScreen must not be true (it requests discrete resizing; the iOS 27 SDK resizes windows regardless)'
);

// Platforms contract: the app is iOS and Android only (apps/mobile/AGENTS.md).
// Expo detects the platform set when the config does not declare one
// (getSupportedPlatforms): `react-native` resolving adds ios and android, and
// `react-dom` resolving adds web. The dev server recorded in
// dev/logs/mobile.log had web in its manifest platforms, so it answered a
// browser request with the web index.html; that page requests a web bundle of
// apps/mobile/index.js, where babel-preset-expo rewrites `react-native` to
// `react-native-web` (not installed), and Metro logs
// `Unable to resolve "react-native-web/dist/exports/AppRegistry"` into the app
// console — a JavaScript error the app never causes. Declaring the two
// platforms makes ManifestMiddleware.checkBrowserRequestAsync false, so a
// browser request falls through to the manifest response instead.
const PLATFORMS = ['ios', 'android'];
check(
  Array.isArray(config.platforms) && sameMembers(config.platforms, PLATFORMS),
  `platforms must be exactly [${PLATFORMS.join(', ')}] (web is not a product target; it bundles an unsupported platform and logs a Metro resolve error into the app console)`
);

const associatedDomains = config.ios?.associatedDomains ?? [];
check(
  associatedDomains.includes(ASSOCIATED_DOMAIN),
  `ios.associatedDomains must contain "${ASSOCIATED_DOMAIN}"`
);
check(
  associatedDomains.includes(PASSKEY_ASSOCIATED_DOMAIN),
  `ios.associatedDomains must contain "${PASSKEY_ASSOCIATED_DOMAIN}"`
);

// Android App Links must claim the same https host as the iOS association and
// the handoff origin. Expo emits one verified VIEW intent filter per host; the
// BROWSABLE and DEFAULT categories are required for a link to open the app.
const intentFilters = config.android?.intentFilters ?? [];
check(
  Array.isArray(intentFilters) &&
    intentFilters.some(
      filter =>
        filter?.action === 'VIEW' &&
        filter?.autoVerify === true &&
        ['BROWSABLE', 'DEFAULT'].every(category => filter?.category?.includes(category)) &&
        Array.isArray(filter?.data) &&
        filter.data.length > 0 &&
        filter.data.every(
          entry =>
            entry?.scheme === 'https' &&
            entry?.host === APP_HOST &&
            typeof entry?.pathPattern === 'string'
        )
    ),
  `android.intentFilters must include a verified VIEW App Link for https://${APP_HOST} with BROWSABLE and DEFAULT categories`
);

// Session handoff: expo-router's Head builds the advertised NSUserActivity URL
// from extra.router.headOrigin and throws in development when it is missing
// (expo-router/build/head/url.js), so an empty `router` silently disables every
// session handoff on iOS.
check(
  config.extra?.router?.headOrigin === HEAD_ORIGIN,
  `extra.router.headOrigin must be "${HEAD_ORIGIN}"`
);
check(
  config.extra?.eas?.projectId === EAS_PROJECT_ID,
  `extra.eas.projectId must be "${EAS_PROJECT_ID}"`
);

// iOS honors `UNNotificationInterruptionLevel.timeSensitive` only when the app
// carries the Time Sensitive Notifications capability; without it the
// needs-input raise is demoted to the platform default and stays quiet in Focus.
check(
  config.ios?.entitlements?.[TIME_SENSITIVE_ENTITLEMENT] === true,
  `ios.entitlements must enable the Time Sensitive Notifications capability (${TIME_SENSITIVE_ENTITLEMENT})`
);
check(
  config.ios?.infoPlist?.[NON_EXEMPT_ENCRYPTION_KEY] === true,
  `ios.infoPlist.${NON_EXEMPT_ENCRYPTION_KEY} must be true`
);
for (const key of IOS_DOCUMENTS_SHARING_KEYS) {
  const value = config.ios?.infoPlist?.[key];
  check(
    value === undefined || value === false,
    `ios.infoPlist.${key} must not be enabled (the app keeps internal files and models in Documents)`
  );
}

const blockedPermissions = config.android?.blockedPermissions ?? [];
check(
  sameMembers(blockedPermissions, BLOCKED_PERMISSIONS),
  `android.blockedPermissions must equal exactly [${BLOCKED_PERMISSIONS.join(', ')}]`
);

const requestedPermissions = config.android?.permissions ?? [];
const missingRequestedPermissions = REQUESTED_PERMISSIONS.filter(
  permission => !requestedPermissions.includes(permission)
);
check(
  missingRequestedPermissions.length === 0,
  `android.permissions must include [${missingRequestedPermissions.join(', ')}]`
);

// iOS permission prompts: Expo's built-in `withLocales` reads the top-level
// `locales` field at prebuild and writes one InfoPlist.strings per tag. The
// evaluated config is the integration guard the unit test cannot give: it
// exercises app.config.ts's real module resolution and the JSON import.
const localizations = config.ios?.infoPlist?.CFBundleLocalizations ?? [];
const locales = config.locales ?? {};
const localeTags = Object.keys(locales);
// The loop below is the assertion set. A config that stopped emitting the list
// would run none of the per-locale checks and still print "OK", so the list has
// to stand on its own before the loop starts.
check(
  localizations.length > 0,
  'ios.infoPlist.CFBundleLocalizations must list the supported language tags'
);
// Exact tags, not a count: swapping one tag for another keeps the length equal
// while dropping one language's prompts and checking another's. The two filters
// only name the offending tags in the failure message. The comparison itself
// runs on the distinct tags, because a repeat names no extra language: the
// assertion asks which languages are named, not how often.
const unlocalizedTags = localeTags.filter(tag => !localizations.includes(tag));
const unlistedTags = localizations.filter(tag => !localeTags.includes(tag));
check(
  sameMembers([...new Set(localizations)], localeTags),
  `ios.infoPlist.CFBundleLocalizations must name exactly the top-level locales tags (without a CFBundleLocalization: [${unlocalizedTags.join(', ')}]; without a locales entry: [${unlistedTags.join(', ')}])`
);
for (const tag of localizations) {
  check(
    Boolean(locales[tag]?.ios) && typeof locales[tag].ios === 'object',
    `locales["${tag}"].ios must be an object`
  );
  // The app target's `<tag>.lproj/Localizable.strings` has exactly one writer:
  // `withAppIntentLocalizations`, which also carries the Focus-filter catalog.
  // Expo's `withLocales` registers a second file at the same bundle path when
  // this key is present, and Xcode fails the build with "Multiple commands
  // produce …/Localizable.strings".
  check(
    !Object.hasOwn(locales[tag]?.ios ?? {}, 'Localizable.strings'),
    `locales["${tag}"].ios must not declare Localizable.strings — Expo would register a second copy beside the App Intent catalog`
  );
  for (const key of PERMISSION_PROMPT_PLIST_KEYS) {
    const value = locales[tag]?.ios?.[key];
    check(
      typeof value === 'string' && value.length > 0,
      `locales["${tag}"].ios["${key}"] must be a non-empty string`
    );
  }
}

const pluginEntries = (config.plugins ?? []).map(plugin =>
  Array.isArray(plugin)
    ? { name: plugin[0], options: plugin[1] }
    : { name: plugin, options: undefined }
);
const pluginNames = pluginEntries.map(entry => entry.name);
/** The sole entry for a plugin name; a duplicate registration is a failure. */
const pluginEntry = name => {
  const entries = pluginEntries.filter(entry => entry.name === name);
  check(entries.length === 1, `plugins must include exactly one "${name}"`);
  return entries.length === 1 ? entries[0] : undefined;
};
for (const { name, reason } of REQUIRED_PLUGINS) {
  check(pluginNames.includes(name), `plugins must include "${name}": ${reason}`);
}
// Without the Sentry Android Gradle Plugin a release build uploads no NDK
// symbols or R8 mapping, and Android native crashes reach Sentry unsymbolicated.
const sentryPlugin = pluginEntry(SENTRY_PLUGIN);
check(
  sentryPlugin?.options?.experimental_android?.enableAndroidGradlePlugin === true,
  `"${SENTRY_PLUGIN}" must set experimental_android.enableAndroidGradlePlugin`
);
const splashOptions = pluginEntry(BRANDED_SPLASH_PLUGIN)?.options;
check(
  !pluginNames.includes('expo-splash-screen') &&
    !pluginNames.includes('./plugins/withAndroidSplashWindowBackground'),
  'the shared branded splash must own native splash registration and mod ordering'
);
check(
  splashOptions?.image === SPLASH_LOGO_IMAGE &&
    splashOptions.backgroundColor === SPLASH_BACKGROUND_COLOR &&
    splashOptions.imageWidth === SPLASH_LOGO_SIZE,
  'the native splash and AnimatedSplashOverlay must read the same mark, colour and size from src/lib/splash-branding.js'
);
check(
  splashOptions?.ios === undefined && splashOptions?.android === undefined,
  'the branded splash must not fork its options by platform'
);
// The `./plugins/withArtifactFileProvider` registration is only the first
// layer: EAS builds and signs the extension from its `appExtensions` entry, and
// the evaluated config is the only place that shows the entry the plugin
// composed.
const appExtensions = config.extra?.eas?.build?.experimental?.ios?.appExtensions ?? [];
const fileProviderExtension = appExtensions.find(
  extension => extension.targetName === 'ArtifactsFileProvider'
);
check(
  fileProviderExtension !== undefined,
  'extra.eas.build.experimental.ios.appExtensions must carry the ArtifactsFileProvider target'
);
// Dev-only capability, asserted where it would break a release: Apple rejects
// the capability sync for `FILEPROVIDER_TESTINGMODE` on the extension's App ID,
// and App Store review rejects the entitlement itself. The release build and
// this assertion share one evaluation, so a production config that carried it
// would fail here before Apple sees it.
if (profile === 'production') {
  const FILE_PROVIDER_TESTING_MODE = IOS_APP_CONTRACT.fileProviderTestingModeEntitlement;
  const FILE_PROVIDER_TESTING_INFO_PLIST_KEY = IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey;
  check(
    !(FILE_PROVIDER_TESTING_MODE in (config.ios?.entitlements ?? {})),
    `a production build must not carry the ${FILE_PROVIDER_TESTING_MODE} app entitlement`
  );
  check(
    !(FILE_PROVIDER_TESTING_INFO_PLIST_KEY in (config.ios?.infoPlist ?? {})),
    `a production build must not carry the ${FILE_PROVIDER_TESTING_INFO_PLIST_KEY} Info.plist key`
  );
  check(
    !(FILE_PROVIDER_TESTING_MODE in (fileProviderExtension?.entitlements ?? {})),
    `a production build must not carry the ${FILE_PROVIDER_TESTING_MODE} extension entitlement`
  );
}

const devClientPlugin = pluginEntry(DEV_CLIENT_PLUGIN);
for (const [option, expected] of Object.entries(DEV_CLIENT_PLUGIN_OPTIONS)) {
  check(
    devClientPlugin?.options?.[option] === expected,
    `plugins "${DEV_CLIENT_PLUGIN}" must set ${option}: ${JSON.stringify(expected)}`
  );
}

// Android release minification: the prebuild reads `extraProguardRules` from
// this option, so a dropped entry silently reintroduces the headless crash.
const buildPropertiesPlugin = pluginEntry(BUILD_PROPERTIES_PLUGIN);
const extraProguardRules = buildPropertiesPlugin?.options?.android?.extraProguardRules;
check(
  typeof extraProguardRules === 'string' &&
    extraProguardRules.includes(HEADLESS_APP_LOADER_KEEP_RULE),
  `plugins "${BUILD_PROPERTIES_PLUGIN}" must keep expo-task-manager's headless app loader (${HEADLESS_APP_LOADER_KEEP_RULE})`
);

// FCM falls back to this channel for a message without `channel_id`; naming a
// channel the app creates stops FirebaseMessaging from logging "Missing Default
// Notification Channel metadata" on every message.
const notificationsPlugin = pluginEntry(NOTIFICATIONS_PLUGIN);
check(
  notificationsPlugin?.options?.defaultChannel === ANDROID_DEFAULT_NOTIFICATION_CHANNEL,
  `plugins "${NOTIFICATIONS_PLUGIN}" must set defaultChannel: "${ANDROID_DEFAULT_NOTIFICATION_CHANNEL}"`
);
check(
  !SILENT_ANDROID_NOTIFICATION_CHANNEL_IDS.includes(ANDROID_DEFAULT_NOTIFICATION_CHANNEL),
  `the FCM default channel must not be silent (${SILENT_ANDROID_NOTIFICATION_CHANNEL_IDS.join(', ')})`
);
check(
  CREATED_ANDROID_NOTIFICATION_CHANNEL_IDS.includes(ANDROID_DEFAULT_NOTIFICATION_CHANNEL),
  `the FCM default channel must be a channel the app creates (${CREATED_ANDROID_NOTIFICATION_CHANNEL_IDS.join(', ')})`
);

const extra = config.extra ?? {};
for (const key of Object.keys(ENV_KEYS)) {
  const value = extra[key];
  check(
    value !== undefined && value !== null && value !== '',
    `extra.${key} must be present and non-empty`
  );
}

// Admission contract: the server issues native credentials only to an attested
// device, and Play Integrity is the Android proof. An optional key would
// otherwise bake an empty value into a release that then cannot sign in.
if (profile === 'production') {
  check(
    typeof extra.playIntegrityProjectNumber === 'string' &&
      extra.playIntegrityProjectNumber.length > 0,
    'a production build must carry extra.playIntegrityProjectNumber (Android cannot attest without it)'
  );
}

const exitCode = report('Expo config contract violations');
if (exitCode !== 0) process.exit(exitCode);

console.log(`Expo config contract OK (profile: ${profile ?? 'none'})`);

import type { ExpoConfig } from 'expo/config';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANDROID_PACKAGE_NAME } from './src/lib/android-app-identity';
import { ANDROID_DEFAULT_NOTIFICATION_CHANNEL } from './src/lib/android-notification-channels';
import { ENV_KEYS, OPTIONAL_ENV_KEYS } from './src/lib/env-keys';
import { DEV_CLIENT_PLUGIN_OPTIONS } from './src/lib/dev-client-plugin';
import { SUPPORTED_LANGUAGES } from './src/i18n/languages.ts';
import { buildFocusFilterStringsFiles } from './src/i18n/focus-filter-locales.ts';
import { buildPermissionPromptLocales } from './src/i18n/permission-prompt-locales.ts';
// Prebuild-time native copy, not app copy — see the widget gallery precedent in
// plugins/withWidgetLocalizations.js. Kept in plugins/ so the runtime i18next
// catalogs (src/i18n/locales) stay free of non-runtime strings.
import FOCUS_FILTER_COPY from './plugins/focus-filter-copy.json';
import PERMISSION_PROMPT_COPY from './plugins/permission-prompt-copy.json';
// The widget gallery's own copy. Native bundle metadata, not app copy — see
// plugins/withWidgetLocalizations.js.
import WIDGET_GALLERY_COPY from './plugins/widget-gallery-copy.json';
// The App Intents' own copy, the twin of the widget gallery's. Native bundle
// metadata, not app copy — see plugins/withAppIntentLocalizations.js.
import APP_INTENT_COPY from './plugins/app-intent-copy.json';
// The iOS app group and File Provider testing-mode contract shared by the app
// config, prebuild plugins, JS mirror paths and build assertions.
import IOS_APP_CONTRACT from './plugins/ios-app-contract.json';
// The Home widget name and press-marker contract shared by the iOS and Android
// widget targets, the prebuild plugins, and runtime press handling.
import HOME_WIDGET_CONTRACT from './plugins/home-widget-contract.json';
// The Android widget name and derived resource naming contract shared by the
// expo config, prebuild plugins, and runtime widget code.
import { ANDROID_WIDGET_NAME } from './plugins/android-widget-contract.js';
import { SENTRY_NATIVE_OPTIONS } from './src/lib/sentry-dsn';
import {
  SPLASH_BACKGROUND_COLOR,
  SPLASH_LOGO_IMAGE,
  SPLASH_LOGO_SIZE,
} from './src/lib/splash-branding';
import { UNIVERSAL_LINK_PATH_PATTERNS } from './src/lib/universal-link-paths';
import {
  APP_HOST,
  assertProductionHost,
  assertUrlScheme,
  PRODUCTION_HOSTS,
  URL_SCHEMES,
} from './src/lib/url-contract';

const isProductionBuild = process.env.EAS_BUILD_PROFILE === 'production';

const EAS_PROJECT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// config/env/targets.yaml is the single source of truth for the EAS mobile
// project ID shared by env-config reconciliation and the EAS secret sync.
// Parse the small eas:mobile block directly so app.config.ts does not need a
// YAML dependency, and support both CJS (__dirname) and ESM consumers of this
// config without emitting `import.meta` syntax that Expo's CJS config loader
// cannot parse.
function resolveConfigDir(): string {
  if (typeof __dirname === 'string') return __dirname;
  const frame = /(file:\/\/[^\s)]+)/.exec(new Error().stack ?? '')?.[1];
  if (frame !== undefined) {
    return dirname(fileURLToPath(frame.replace(/:\d+:\d+$/, '')));
  }
  return process.cwd();
}

function loadEasMobileProjectId(): string {
  const manifestPath = resolve(resolveConfigDir(), '../../config/env/targets.yaml');
  const text = readFileSync(manifestPath, 'utf8');
  const lines = text.split(/\r?\n/);
  const targetIndex = lines.findIndex(line => /^  eas:mobile:\s*(?:#.*)?$/.test(line));
  if (targetIndex === -1) {
    throw new Error(`Missing eas:mobile target in ${manifestPath}`);
  }
  const anchors = new Map<string, string>();
  for (const line of lines) {
    const anchor = /^\s*(?:projectId|[^:#]+):\s*&([^\s#]+)\s+(.+?)\s*$/.exec(line);
    if (!anchor || anchor[1] === undefined || anchor[2] === undefined) continue;
    const value = parseYamlScalar(anchor[2]);
    if (value !== undefined) anchors.set(anchor[1], value);
  }
  let raw: string | undefined;
  for (let index = targetIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    if (!/^    /.test(line)) break;
    const match = /^    projectId:\s*(.*?)\s*$/.exec(line);
    if (match?.[1] !== undefined) {
      raw = parseYamlScalar(match[1], anchors);
      break;
    }
  }
  if (raw === undefined) {
    throw new Error(`Missing projectId for eas:mobile in ${manifestPath}`);
  }
  if (!EAS_PROJECT_ID_PATTERN.test(raw)) {
    throw new Error(`Invalid eas:mobile projectId in ${manifestPath}: ${raw}`);
  }
  return raw;
}

function parseYamlScalar(
  input: string,
  anchors: ReadonlyMap<string, string> = new Map()
): string | undefined {
  let value = input.trim();
  const anchor = /^&[^\s#]+\s*/.exec(value);
  if (anchor) value = value.slice(anchor[0].length).trim();
  if (value.startsWith('*')) {
    const name = /^\*([^\s#]+)/.exec(value)?.[1];
    return name === undefined ? undefined : anchors.get(name);
  }
  if (value.startsWith('"')) {
    const end = value.lastIndexOf('"');
    return end > 0 ? value.slice(1, end) : undefined;
  }
  if (value.startsWith("'")) {
    const end = value.lastIndexOf("'");
    return end > 0 ? value.slice(1, end) : undefined;
  }
  value = value.replace(/\s+#.*$/, '').trim();
  return value.length > 0 ? value : undefined;
}

const EAS_MOBILE_PROJECT_ID = loadEasMobileProjectId();

// The Android channel Firebase falls back to when an FCM message omits
// `channel_id` (packages/notifications `ANDROID_NOTIFICATION_CHANNELS`). The
// server omits the id for a token whose app version it never recorded
// (push-presentation.ts `androidChannelIdForPushDataToAppVersion`), so this
// fallback still carries needs-input/chat alerts that must alert. It therefore
// has to be a channel the app creates with sound and vibration. The progress
// channel is silent by design (src/lib/notifications.ts
// `SILENT_ANDROID_NOTIFICATION_CHANNEL_IDS`), so naming it here would deliver
// every unaddressed alert silently; `needs-input` is the app-owned sounding
// channel for the alert kinds. Every start creates it, and the headless
// background task creates it too (src/lib/notifications.ts
// `runBackgroundNotificationTask`) because a headless start never evaluates the
// root layout. Naming it in the manifest as Firebase's default silences
// "Missing Default Notification Channel metadata".

// expo-task-manager resolves its headless app loader by name from
// AndroidManifest metadata (`org.unimodules.core.AppLoader#react-native-headless`
// in expo-modules-core). The class's `@DoNotStrip` sits on the constructor, not
// the class, so expo-modules-core's class-level consumer keep rule does not
// match it: R8 removes the class from a minified release, `Class.forName`
// throws ClassNotFoundException, `TaskService.getAppLoader` returns null, and a
// background FCM data message either NPEs in `TaskService.executeTask` or drops
// the task. Keep the class name and its no-arg constructor so the headless task
// runs in release builds.
const ANDROID_HEADLESS_APP_LOADER_PROGUARD_RULES = [
  '# expo-task-manager headless app loader, resolved reflectively by name.',
  '-keep class expo.modules.adapters.react.apploader.RNHeadlessAppLoader { <init>(); }',
].join('\n');

// Required env is fatal by build intent: a production build must never ship
// with a missing value, so throw under EAS_BUILD_PROFILE === 'production'.
// Otherwise keep the old behavior: warn under GITHUB_ACTIONS, throw locally.
const missing = Object.values(ENV_KEYS).filter(key => !process.env[key]);
if (missing.length > 0) {
  const message = `Missing required environment variables: ${missing.join(', ')}`;
  if (isProductionBuild) {
    throw new Error(message);
  } else if (process.env.GITHUB_ACTIONS) {
    console.warn(`⚠️  ${message}`);
  } else {
    throw new Error(message);
  }
}

// URL contract: every URL value must use its allowed scheme. Non-production
// builds additionally permit http:/ws: for local development; production
// builds also assert the host against the production allowlist. A URL key may
// be required or optional, so its name comes from both maps; the explicit type
// makes a URL_SCHEMES key with no name in either map a type error.
const URL_ENV_NAMES: Record<keyof typeof URL_SCHEMES, string> = {
  ...ENV_KEYS,
  ...OPTIONAL_ENV_KEYS,
};
for (const key of Object.keys(URL_SCHEMES) as (keyof typeof URL_SCHEMES)[]) {
  const value = process.env[URL_ENV_NAMES[key]];
  if (!value) continue;
  assertUrlScheme(key, value, URL_SCHEMES[key], { allowInsecure: !isProductionBuild });
  if (isProductionBuild) {
    assertProductionHost(key, value, PRODUCTION_HOSTS);
  }
}

// Source-map gate: an unauthenticated production artifact must never reach the
// stores with silently missing symbolication.
if (isProductionBuild && !process.env.SENTRY_AUTH_TOKEN) {
  throw new Error(
    'Missing SENTRY_AUTH_TOKEN: production builds require an authenticated Sentry source-map upload.'
  );
}

// Admission gate: the server issues native credentials only to a device that
// proves Play Integrity or App Attest. A production build without the project
// number ships an Android app that cannot attest, so the app would be unable
// to sign in.
if (isProductionBuild && !process.env[OPTIONAL_ENV_KEYS.playIntegrityProjectNumber]) {
  throw new Error(
    'Missing GOOGLE_PLAY_INTEGRITY_PROJECT_NUMBER: a production build requires it, or the Android app cannot attest and native sign-in is refused.'
  );
}

// Prebuild-time native copy, one `ios` entry per supported language. Expo's
// built-in `withLocales` plugin writes the usage-description keys into
// `<tag>.lproj/InfoPlist.strings`. The `ios` key is the capability, not a
// scope: an `.lproj/InfoPlist.strings` catalog is an Apple bundle format whose
// keys here are iOS `NS*UsageDescription` keys, and Android has no per-locale
// equivalent (the system draws its own permission prompts), so the Android
// prebuild has nothing to write. It is deliberately NOT given the Focus-filter
// `Localizable.strings`: Expo would then register a second copy of the app
// bundle's `<tag>.lproj/Localizable.strings` beside the App Intent catalog
// `withAppIntentLocalizations` already writes, and Xcode fails the build with
// "Multiple commands produce …/Localizable.strings". That catalog travels to the
// single app-target writer instead (`additionalStrings` below).
const permissionLocales = buildPermissionPromptLocales(PERMISSION_PROMPT_COPY);
const focusFilterCatalog = buildFocusFilterStringsFiles(FOCUS_FILTER_COPY);
const nativeLocales: ExpoConfig['locales'] = Object.fromEntries(
  SUPPORTED_LANGUAGES.map(tag => [tag, { ios: permissionLocales[tag].ios }])
);

const config: ExpoConfig = {
  name: 'Kilo',
  owner: 'kilocode',
  slug: 'kilo-app',
  // This version must stay at or above AGENT_CHANNEL_SPLIT_APP_VERSION in
  // @kilocode/notifications: that is the first build that creates the split
  // agent channels, so older tokens stay on the legacy `agent` channel.
  version: '1.0.18',
  // Rotation is supported on iOS and Android: `default` resolves to portrait +
  // both landscapes in UISupportedInterfaceOrientations on iOS and all
  // orientations in the Android manifest, satisfying WCAG 1.3.4 (Orientation)
  // without claiming an "essential" exception. Rotation does not describe the
  // window: the iOS 27 SDK makes every window resizable on its own, so
  // `ios.requireFullScreen` below is a resizing preference, not a scope.
  orientation: 'default',
  icon: './assets/images/logo.png',
  // Both schemes are always registered: `kiloapp` carries the app links, and
  // `com.kilocode.kiloapp` is the UTS OAuth callback the sign-in flow returns
  // to. Kilo links stay first so a bare `kiloapp:` link keeps resolving.
  scheme: ['kiloapp', 'com.kilocode.kiloapp'],
  userInterfaceStyle: 'automatic',
  // iOS and Android only (apps/mobile/AGENTS.md): there is no web target, and
  // the dev server's web page is not a product surface. Left undeclared, Expo
  // *detects* the set (getSupportedPlatforms): `react-native` resolving adds
  // ios and android, and `react-dom` resolving adds web. The dev server that
  // produced dev/logs/mobile.log had web in its manifest platforms, so it
  // answered a browser request with the web index.html, and that page requests
  // a web bundle of this entry: babel-preset-expo rewrites `react-native` to
  // `react-native-web` (not installed), and Metro logged
  // `Unable to resolve "react-native-web/dist/exports/AppRegistry"` into the
  // app console — a JavaScript error the app never caused. Naming the two
  // platforms makes ManifestMiddleware.checkBrowserRequestAsync false, so a
  // browser request falls through to the manifest response instead of the web
  // page whether or not the workspace resolves `react-dom`.
  // Asserted in scripts/assert-expo-config.mjs.
  platforms: ['ios', 'android'],
  // Per-locale native strings. Expo's built-in `withLocales` writes a
  // `<tag>.lproj/InfoPlist.strings` per tag at prebuild from the
  // usage-description keys (the plugin options below stay as the base Info.plist
  // value). `ios`-nested because only iOS has this catalog: Android defines no
  // per-locale native string file for permission prompts, so its `withLocales`
  // resolves each tag to nothing by capability rather than by omission.
  // `withAppIntentLocalizations` writes the same bundle's `Localizable.strings`.
  locales: nativeLocales,
  ios: {
    // iOS 18+ appearance variants. `light` is the existing icon unchanged; `dark` keeps the
    // canonical mobile brand yellow on a dark backdrop; `tinted` is grayscale because iOS
    // applies its own tint. All three are opaque 1024x1024 — Expo requires the icon to fill
    // the square with no transparent pixels.
    icon: {
      light: './assets/images/logo.png',
      dark: './assets/images/logo-dark.png',
      tinted: './assets/images/logo-tinted.png',
    },
    bundleIdentifier: IOS_APP_CONTRACT.bundleIdentifier,
    // Apple deprecated `UIRequiresFullScreen` in iOS 27: it no longer opts an
    // app out of resizing, it asks for discrete resizing only. `false` keeps
    // continuous resizing, which the shared geometry helpers already serve
    // (src/lib/screen-insets.ts, narrow-layout.ts, tab-bar-layout.ts,
    // form-sheet.ts). With `supportsTablet`, Expo's config plugin then writes
    // all four `UISupportedInterfaceOrientations~ipad` values, which App Store
    // validation requires of a resizable iPad app (ITMS-90474).
    requireFullScreen: false,
    supportsTablet: true,
    usesAppleSignIn: true,
    // `webcredentials` is the passkey half of the claim: it lets the iOS
    // platform authenticator offer the passkey created at app.kilo.ai (the
    // relying-party id) inside the app. It is the one platform-specific line
    // the feature needs, and only because the platform has no equivalent
    // app-config capability: the Associated Domains entitlement is how iOS's
    // AuthenticationServices learns the association, while Android's
    // Credential Manager resolves the same association from the
    // `delegate_permission/common.get_login_creds` relation served at
    // apps/web/public/.well-known/assetlinks.json. Both platforms therefore
    // share the one relying-party id, the one hosted association, and the one
    // credential set; only the declaration's location differs. `applinks` keeps
    // universal links.
    associatedDomains: [`applinks:${APP_HOST}`, `webcredentials:${APP_HOST}`],
    entitlements: {
      // App Attest, used by @expo/app-integrity for native admission. `production`
      // is required for App Store builds; a development build against the
      // production environment still attests, it just uses Apple's dev servers
      // when the app is signed with a development profile.
      'com.apple.developer.devicecheck.appattest-environment': 'production',
      // Needs-input pushes are sent with the `time-sensitive` interruption
      // level so they break through Do Not Disturb and a Focus. iOS grants
      // that level only to an app entitled to it, and the same capability must
      // be enabled on the App ID (`com.kilocode.kiloapp`) in the Apple
      // Developer portal for a provisioning profile to include it.
      'com.apple.developer.usernotifications.time-sensitive': true,
      // A GGUF context for on-device llama.rn inference needs the raised memory
      // ceiling. These stay on for every build profile: EAS syncs App ID
      // capabilities from the entitlements of whichever build or `eas
      // credentials` run touches `com.kilocode.kiloapp`, so a run without them
      // disables both capabilities and the App Store profile loses them.
      'com.apple.developer.kernel.extended-virtual-addressing': true,
      'com.apple.developer.kernel.increased-memory-limit': true,
      // Dev-only: the process that registers the artifacts File Provider domain
      // and sets its automatically-enabled testing mode is the app itself, and
      // iOS checks the calling process's entitlements. Apple does not grant
      // this capability on distribution profiles, so production builds must
      // not carry it (with the paired extension entitlement in
      // plugins/withArtifactFileProvider.js).
      ...(isProductionBuild ? {} : { [IOS_APP_CONTRACT.fileProviderTestingModeEntitlement]: true }),
    },
    infoPlist: {
      // The bundled SSH client (modules/kilo-ssh) ships its own encryption:
      // the SSH transport ciphers and the age export format.
      ITSAppUsesNonExemptEncryption: true,
      // Custom LAN backends require an app-level approval before each endpoint
      // can use HTTP. ATS stays enabled for public HTTPS endpoints.
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      NSLocalNetworkUsageDescription: permissionLocales.en.ios.NSLocalNetworkUsageDescription,
      // iOS reads this list, not the JS catalog. Without it the system treats
      // the app as English-only, so OS-drawn text we cannot translate — the
      // native Sign in with Apple button above all — stays English on a
      // localized device.
      CFBundleLocalizations: [...SUPPORTED_LANGUAGES],
      NSAdvertisingAttributionReportEndpoint: 'https://appsflyer-skadnetwork.com/',
      // Apple's raw key for AdAttributionKit postback copies is the top-level
      // string `AttributionCopyEndpoint` (Xcode displays it as "AdAttributionKit -
      // Postback Copy URL"). A nested AdAttributionKit dictionary is silently
      // ignored by iOS, so copies never reached AppsFlyer.
      AttributionCopyEndpoint: 'https://appsflyer-skadnetwork.com/',
      // Shared with the native iOS readers so the app group comes from one
      // build-time contract rather than a duplicated Swift string literal.
      KiloAppGroupIdentifier: IOS_APP_CONTRACT.appGroupIdentifier,
      // Dev-only signal paired with the testing-mode entitlement above: the
      // artifacts provider module reads it from the app bundle's Info.plist
      // to decide whether to register the domain with the automatically-
      // enabled testing mode. `#if DEBUG` is the wrong gate — EAS builds
      // non-production profiles with the Release configuration — so the
      // profile is the signal on both sides.
      ...(isProductionBuild ? {} : { [IOS_APP_CONTRACT.fileProviderTestingInfoPlistKey]: true }),
    },
  },
  android: {
    googleServicesFile: './google-services.json',
    package: ANDROID_PACKAGE_NAME,
    adaptiveIcon: {
      backgroundColor: '#FFDD00',
      foregroundImage: './assets/images/android-icon-foreground.png',
      backgroundImage: './assets/images/android-icon-background.png',
      monochromeImage: './assets/images/android-icon-foreground.png',
    },
    // Keep the platform's classic back delivery. React Native 0.86 only
    // installs its OnBackPressedCallback workaround when the device runs
    // API 36+ (`AndroidVersion.isAtLeastTargetSdk36`), so opting into
    // predictive back (`android:enableOnBackInvokedCallback="true"`) on an
    // API 33-35 device routes Back straight to finish() and the JS
    // `hardwareBackPress` event never fires. API 36 devices enforce
    // predictive back regardless, where React Native does install the
    // callback, so `false` is correct on every API level.
    predictiveBackGestureEnabled: false,
    blockedPermissions: [
      'android.permission.READ_MEDIA_IMAGES',
      'android.permission.READ_MEDIA_VIDEO',
      'android.permission.READ_MEDIA_AUDIO',
    ],
    // Android drops a channel's app-requested `bypassDnd` unless the app has Do
    // Not Disturb policy access: AOSP resets bypassDnd to false when
    // NotificationManagerService reports hasDndAccess false, and the user-facing
    // Do Not Disturb access list (Settings > Special app access) is built from
    // exactly the packages holding this normal-protection marker permission. The
    // user grants that system row; only then does the needs-input channel's
    // `bypassDnd: true` (src/lib/notifications.ts) survive, and the next launch
    // re-asserts it because `ensureAndroidNotificationChannels()` runs at
    // startup (src/app/_layout.tsx). Deliberately no in-app screen or prompt:
    // the system owns this choice.
    permissions: ['android.permission.ACCESS_NOTIFICATION_POLICY'],
    intentFilters: [
      {
        action: 'VIEW',
        autoVerify: true,
        data: UNIVERSAL_LINK_PATH_PATTERNS.map(pathPattern => ({
          scheme: 'https',
          host: APP_HOST,
          pathPattern,
        })),
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ],
  },
  plugins: [
    ['expo-dev-client', DEV_CLIENT_PLUGIN_OPTIONS],
    [
      'expo-build-properties',
      {
        android: {
          enableMinifyInReleaseBuilds: true,
          // Keep expo-task-manager's reflectively-loaded headless app loader.
          // R8 runs on release builds and llama.rn's JSI bindings are reached
          // only through JNI, so every com.rnllama class has to be kept too.
          extraProguardRules: `${ANDROID_HEADLESS_APP_LOADER_PROGUARD_RULES}\n-keep class com.rnllama.** { *; }`,
          // Old release AABs shipped without resource shrinking. Keep this on so
          // the unused zz_unused_shrink_sentinel raw resource is stripped and
          // the inspector contract can catch a shrink regression before it lands.
          enableShrinkResourcesInReleaseBuilds: true,
          usePrecompiledHeaders: true,
        },
        ios: {
          ccacheEnabled: true,
          // iOS consumes React Native Core prebuilt by default, so the pnpm patch
          // over RCTComponentViewFactory.mm would never compile into the app.
          // The Expo Podfile maps this to ENV['RCT_USE_PREBUILT_RNCORE'] = '0'
          // (KILO-APP-6H; react/react-native#58299).
          // Compile the registration and mounting guards in patches/react-native@0.88.1.patch.
          buildReactNativeFromSource: true,
          // Keep modular_headers on GoogleUtilities/RecaptchaInterop for the local
          // KiloGoogleSignIn Swift static framework (GoogleSignIn ~> 10.1.0) and AppCheckCore.
          extraPods: [
            { name: 'GoogleUtilities', modular_headers: true },
            { name: 'RecaptchaInterop', modular_headers: true },
          ],
        },
      },
    ],
    // llama.cpp for on-device GGUF inference. Each option below turns off a
    // plugin behavior that is on by default. The podspec already compiles
    // itself as C++20, and the app offloads nothing to Android GPUs, so neither
    // global Podfile flags nor Qualcomm native libraries belong in the
    // manifest. The plugin adds the iOS memory entitlements only under the
    // production profile, so ios.entitlements declares them for every profile.
    [
      'llama.rn',
      {
        enableEntitlements: false,
        forceCxx20: false,
        enableOpenCLAndHexagon: false,
      },
    ],
    [
      'expo-speech-recognition',
      {
        microphonePermission: PERMISSION_PROMPT_COPY.en.NSMicrophoneUsageDescription,
        speechRecognitionPermission: PERMISSION_PROMPT_COPY.en.NSSpeechRecognitionUsageDescription,
      },
    ],
    'expo-router',
    'expo-image',
    // Inline video file parts in the session transcript (file-part-renderer).
    'expo-video',
    [
      'expo-image-picker',
      {
        cameraPermission: PERMISSION_PROMPT_COPY.en.NSCameraUsageDescription,
        photosPermission: PERMISSION_PROMPT_COPY.en.NSPhotoLibraryUsageDescription,
      },
    ],
    'expo-font',
    // The app owns its Android backup rules (plugins/withAndroidManifestFix.js
    // writes the union of the SecureStore and AppsFlyer exclusions). Disable the
    // module's own backup configuration so prebuild does not warn that other
    // rules are already present.
    ['expo-secure-store', { configureAndroidBackup: false }],
    [
      'expo-local-authentication',
      { faceIDPermission: PERMISSION_PROMPT_COPY.en.NSFaceIDUsageDescription },
    ],
    'expo-sharing',
    // Encrypts the local persistence database (kilo-persist.db) with SQLCipher.
    // The key is generated from expo-crypto and held in SecureStore; see
    // src/lib/persist/encrypted-kv.ts.
    ['expo-sqlite', { useSQLCipher: true }],
    [
      'expo-notifications',
      {
        icon: './assets/images/android-notification-icon.png',
        color: '#FFDD00',
        // Name the channel Firebase falls back to when a message omits
        // `channel_id`. Without it FirebaseMessaging logs "Missing Default
        // Notification Channel metadata in AndroidManifest" on every message.
        defaultChannel: ANDROID_DEFAULT_NOTIFICATION_CHANNEL,
        // iOS requires `remote-notification` in UIBackgroundModes for the
        // headless background task (`registerTaskAsync`) to deliver a data-only
        // `active_agents_glanceable` push while the app is not in the foreground.
        enableBackgroundRemoteNotifications: true,
      },
    ],
    // Registers the BGTaskScheduler identifier and the `processing` background
    // mode for the periodic glanceable refresh, the fallback for a dropped push
    // (src/lib/glanceable-refresh-task.ts).
    'expo-background-task',
    'expo-web-browser',
    // Must stay before '@sentry/react-native/expo': it edits the RNSentrySDK.start() line that plugin writes.
    './plugins/withReactMountLogBreadcrumbs',
    [
      '@sentry/react-native/expo',
      {
        url: 'https://sentry.io/',
        project: 'kilo-app',
        organization: 'anaconda-nq',
        useNativeInit: true,
        options: SENTRY_NATIVE_OPTIONS,
        // Android release builds upload NDK debug symbols and the R8 mapping, so
        // native tombstones (libhermes, libreactnative, Expo modules) and Java
        // frames symbolicate. The default sentry.gradle.kts uploads only JS source maps.
        experimental_android: { enableAndroidGradlePlugin: true },
      },
    ],
    // One native splash configuration and shared AnimatedSplashOverlay lifecycle
    // for iOS and Android. The wrapper documents the native backing-surface
    // capability exception and owns its mod ordering with expo-splash-screen.
    // The asset, colour and size come from src/lib/splash-branding.js, the one
    // module the overlay reads too, so the two surfaces cannot drift.
    [
      './plugins/withBrandedSplash',
      {
        image: SPLASH_LOGO_IMAGE,
        backgroundColor: SPLASH_BACKGROUND_COLOR,
        imageWidth: SPLASH_LOGO_SIZE,
      },
    ],
    'expo-apple-authentication',
    // Play store, pinned: `modules.horizon` and `modules.amazon.fireOS` are the
    // flags the plugin reads, so pinning both false keeps a stray
    // EXPO_IAP_HORIZON or EXPO_IAP_FIREOS from selecting another store. With no
    // store pinned the plugin logs "No store pin; Gradle picks the store from
    // the task flavor or the connected debug device", which is expected output,
    // not a misconfiguration.
    ['expo-iap', { modules: { horizon: false, amazon: { fireOS: false } } }],
    [
      'expo-tracking-transparency',
      {
        userTrackingPermission: PERMISSION_PROMPT_COPY.en.NSUserTrackingUsageDescription,
      },
    ],
    ['react-native-appsflyer', { shouldUsePurchaseConnector: true }],
    // Local wrapper: pnpm isolation + Kilo target-name collision (see plugin).
    [
      './plugins/withExpoShareIntent',
      {
        iosActivationRules: {
          NSExtensionActivationSupportsText: true,
          NSExtensionActivationSupportsWebURLWithMaxCount: 1,
          NSExtensionActivationSupportsWebPageWithMaxCount: 1,
          NSExtensionActivationSupportsImageWithMaxCount: 5,
          NSExtensionActivationSupportsFileWithMaxCount: 5,
        },
        androidIntentFilters: ['text/*', '*/*'],
        androidMultiIntentFilters: ['*/*'],
        iosAppGroupIdentifier: IOS_APP_CONTRACT.appGroupIdentifier,
        // Display name "Kilo" is applied by the wrapper; target is ShareExtension
        // because iosShareExtensionName "Kilo" collides with the main app target.
        iosShareExtensionName: 'Kilo',
      },
    ],
    './plugins/withAndroidManifestFix',
    // Font size, display size, language and direction changes are handled in
    // place by the running activity, like rotation and dark mode. Without them
    // Android recreates MainActivity and the app restarts at its first route.
    './plugins/withAndroidConfigChanges',
    // Window background follows the app theme (values-night aware) so the
    // rotation surface resize never paints a foreign blank frame.
    './plugins/withAndroidRotationSurface',
    // Android 15+ draws text from glyph bounds while React Native measures it
    // from advances, which clips words in a script the fallback font supplies.
    // Android-only by capability: iOS has one text layout for both jobs, so its
    // half is nothing. See the plugin's doc comment.
    './plugins/withAndroidTextViewBounds',
    // One implementation for iOS and Android: the discard confirm is the same
    // shared `Alert.alert` call on both platforms, and iOS's `UIAlertController`
    // already draws that copy as given (it exposes no casing transform to
    // override). Android is the one platform that lacks the capability —
    // AppCompat's stock button-bar text appearance forces ALL-CAPS — so the
    // plugin's single platform piece is the AppTheme override it writes, and it
    // is registered once here for both prebuilds.
    './plugins/withAndroidAlertDialogButtonCase',
    // Alert dialogs (Alert.alert) follow the app theme too: AppCompat's
    // DayNight defaults are #424242 / teal, not the app's surfaces. Android-only
    // by capability — iOS's UIAlertController already follows the system
    // appearance and takes no app-token override (see the plugin's doc comment).
    './plugins/withAndroidAlertDialogTheme',
    // Overrides androidx.compose.ui's `close_sheet` accessibility string — the
    // label Material3 gives the dismiss scrim of every native sheet — with the
    // app's own `common.close` for all 87 languages. Android-only: the resource
    // exists only in the androidx compose artifacts.
    './plugins/withAndroidSheetCloseLabel',
    './plugins/withAndroidExpoModuleRepos',
    // Compiles the App Intents in the app target (see the plugin): the static
    // KiloAppActions pod has no bundle for the system to load intents from.
    './plugins/withKiloAppIntents',
    // Writes the app target's single `Localizable.strings` per language: the
    // four App Intent actions and their parameters resolve their
    // `LocalizedStringResource` literals against it, and the Focus-filter copy
    // is appended to the same file (`additionalStrings`), so the bundle has one
    // producer. The app-target twin of the widget registration below.
    [
      './plugins/withAppIntentLocalizations',
      {
        languages: [...SUPPORTED_LANGUAGES],
        copy: APP_INTENT_COPY,
        additionalStrings: focusFilterCatalog,
      },
    ],
    // Declares the app's languages on the widget extension, which expo-widgets
    // leaves English-only. This must be registered BEFORE 'expo-widgets':
    // dangerous mods run in reverse registration order, so the earlier entry
    // runs last and sees the Info.plist expo-widgets has already written.
    [
      './plugins/withWidgetLocalizations',
      { languages: [...SUPPORTED_LANGUAGES], copy: WIDGET_GALLERY_COPY },
    ],
    // Aggregate "Active Agents" glanceable surfaces: one Live Activity plus Home
    // Screen and Lock Screen widgets, rendered by src/glanceable-ios. The widget
    // target reuses the existing app group; no second group is created.
    // Native Home refresh runs after expo-widgets' source generation (mods run in reverse).
    './plugins/withHomeWidgetRefresh',
    [
      'expo-widgets',
      {
        groupIdentifier: IOS_APP_CONTRACT.appGroupIdentifier,
        bundleIdentifier: `${IOS_APP_CONTRACT.bundleIdentifier}.ExpoWidgetsTarget`,
        enablePushNotifications: true,
        widgets: [
          {
            name: HOME_WIDGET_CONTRACT.widgetName,
            displayName: WIDGET_GALLERY_COPY.en.displayName,
            description: WIDGET_GALLERY_COPY.en.description,
            contentMarginsDisabled: false,
            // Home Screen: the small square, the medium row, and the large
            // StandBy card. The large family carries the three counts plus the
            // newest result below them, so its extra height is used rather
            // than left as the whitespace that read as unfinished.
            supportedFamilies: [
              'systemSmall',
              'systemMedium',
              'systemLarge',
              'accessoryCircular',
              'accessoryRectangular',
              'accessoryInline',
            ],
          },
        ],
      },
    ],
    // The iOS File Provider extension that shows the artifact mirror in the
    // Files app: its Xcode target, Pods integration and EAS app-extension entry.
    './plugins/withArtifactFileProvider',
    // The iOS notification service extension that drops an agent-progress push
    // the active Focus excluded. The foreground handler in
    // src/lib/notifications.ts cannot see a background delivery, so this
    // extension is the delivery path the per-Focus choice holds on. The server
    // marks exactly the pushes it may drop with `mutable-content`
    // (iosMutableContentForPushData in @kilocode/notifications). Appears in
    // PlugIns as Kilo's extension, and reads the same app group as the widget.
    [
      './plugins/withNotificationFocusFilter',
      { appGroupIdentifier: IOS_APP_CONTRACT.appGroupIdentifier },
    ],
    // Local Expo module for Android Live Updates (no-op until slice `and`).
    './plugins/withActiveAgentsLiveUpdate',
    // Translates the Android widget-picker entry, which the widget library
    // leaves English-only. Registered BEFORE the widget plugin for the same
    // reason as the iOS pair above: mods run in reverse registration order.
    [
      './plugins/withAndroidWidgetLocalizations',
      {
        widgetName: ANDROID_WIDGET_NAME,
        languages: [...SUPPORTED_LANGUAGES],
        copy: WIDGET_GALLERY_COPY,
      },
    ],
    // No-op until slice `and` writes src/glanceable-android/widget-config.json.
    './plugins/withActiveAgentsAndroidWidget',
    // Registers the reversed GOOGLE_IOS_CLIENT_ID URL scheme in Info.plist so
    // GoogleSignIn-iOS receives OAuth callbacks via KiloGoogleSignInAppDelegateSubscriber.
    ...(process.env[OPTIONAL_ENV_KEYS.googleIosClientId]
      ? [
          [
            './plugins/withGoogleIosUrlScheme',
            { iosClientId: process.env[OPTIONAL_ENV_KEYS.googleIosClientId] },
          ] as [string, { iosClientId: string }],
        ]
      : []),
  ],
  experiments: {
    typedRoutes: true,
    reactCompiler: true,
  },
  extra: {
    ...Object.fromEntries(Object.entries(ENV_KEYS).map(([key, env]) => [key, process.env[env]])),
    ...Object.fromEntries(
      Object.entries(OPTIONAL_ENV_KEYS).map(([key, env]) => [key, process.env[env]])
    ),
    // Expo Head reads this as the handoff origin before it registers the
    // session's NSUserActivity, and it throws in development when the value is
    // missing (expo-router/build/head/url.js). Handoff is an iOS capability:
    // expo-router resolves an Android `Head` that renders nothing and reads no
    // origin, so this value is inert there and the session-handoff advertiser
    // needs no platform branch around it. It is the origin of the associated
    // domain in `ios.associatedDomains`, asserted in
    // scripts/assert-expo-config.mjs so the requirement is checked rather than
    // remembered.
    router: { headOrigin: `https://${APP_HOST}` },
    isProductionBuild,
    eas: {
      projectId: EAS_MOBILE_PROJECT_ID,
    },
  },
};

export default config;

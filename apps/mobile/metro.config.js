// Learn more https://docs.expo.io/guides/customizing-metro
const fs = require('node:fs');
const path = require('node:path');
const { getSentryExpoConfig } = require('@sentry/react-native/metro');
const { withNativewind } = require('nativewind/metro');
const { syncI18nCatalogAssets, watchI18nCatalogAssets } = require('./tools/sync-i18n-assets.mjs');

const monorepoRoot = path.resolve(__dirname, '../..');

syncI18nCatalogAssets();
// Locale JSON edits during a running dev server regenerate the bundled `.txt`
// catalogs, so Metro rebuilds with the new copy instead of serving the bytes
// generated at startup. Only `expo start` runs with NODE_ENV=development;
// production exports, EAS builds, plain-Node scripts that require this config,
// and Vitest runs have nothing consuming the live refresh.
if (process.env.NODE_ENV === 'development' && !process.env.VITEST) {
  watchI18nCatalogAssets();
}

/** @type {import('expo/metro-config').MetroConfig} */
const config = getSentryExpoConfig(__dirname, {
  autoWrapExpoRouterErrorBoundary: true,
});

// Allow Metro to resolve workspace files and pnpm's real package paths
config.watchFolders = [...new Set([...(config.watchFolders || []), monorepoRoot])];

// Let workspace package dependencies (jotai, zod, etc.) resolve from the monorepo root node_modules
config.resolver.nodeModulesPaths = [
  ...(config.resolver.nodeModulesPaths || []),
  path.resolve(monorepoRoot, 'node_modules'),
];

// Let Metro resolve the generated `drizzle/*.sql` migrations, which
// `drizzle/migrations.js` imports and babel-plugin-inline-import inlines.
config.resolver.sourceExts.push('sql');

// Bundle vendored text assets (the Mermaid script in `assets/vendor/` and the
// generated localization catalogs in `assets/generated/i18n/`) as files, not as
// modules: both are read from disk at runtime.
config.resolver.assetExts.push('txt');

const CATALOGS_MODULE = path.join(__dirname, 'src', 'i18n', 'catalogs.ts');
const GENERATED_I18N_ASSETS_DIR = path.join(__dirname, 'assets', 'generated', 'i18n');
const LOCALE_CATALOG_SPECIFIER = /^\.\/locales\/([A-Za-z0-9-]+)\.json$/;

/**
 * Resolve non-English catalog requires originating from `src/i18n/catalogs.ts`
 * to minified `.txt` file assets, keeping all 86 translations out of the main
 * JS bundle. `en.json` stays a module, and other importers (tests, tooling)
 * keep resolving the JSON source files.
 */
function resolveCatalogAsset(context, moduleName) {
  if (path.resolve(context.originModulePath) !== CATALOGS_MODULE) return null;
  const match = LOCALE_CATALOG_SPECIFIER.exec(moduleName);
  if (!match || match[1] === 'en') return null;
  const assetPath = path.join(GENERATED_I18N_ASSETS_DIR, `${match[1]}.txt`);
  if (!fs.existsSync(assetPath)) return null;
  return { type: 'sourceFile', filePath: assetPath };
}

// Keep colocated tests out of the app bundle. Expo Router's require.context matches
// every `.tsx` under `src/app`, so a `*.test.tsx` next to a route registers as a route
// and drags vitest (and vite) into the bundle, which Metro cannot transform.
config.resolver.blockList = [
  ...(config.resolver.blockList || []),
  /[\\/]apps[\\/]mobile[\\/]src[\\/].*\.test\.[jt]sx?$/,
];

// Drop the unused Material Symbols font chain from the bundle.
//
// `expo-router`'s <Tabs> statically pulls `expo-symbols` (via withLayoutContext ->
// native-tabs -> materialIconConverter.android). `expo-symbols` require()s all 7
// Android Material Symbols weights (~6.7MB) at module scope, through both the
// `@expo-google-fonts/material-symbols` barrel (SymbolView) and the per-weight
// subpaths (android/weights/*). This app renders lucide icons and never renders
// <NativeTabs>/<SymbolView>, so those fonts are loaded-but-unused: the `.ttf`
// values are only consumed lazily inside SymbolView (via useFonts), which is
// never mounted. Resolving these specifiers to an empty module removes the font
// bytes while leaving the never-rendered code paths harmlessly referencing
// `undefined`. iOS uses native SF Symbols and never reaches this chain.
const MATERIAL_SYMBOLS_PKG = '@expo-google-fonts/material-symbols';
// Drop iOS-only Live Activity and widget modules from Android bundles.
//
// Metro does not eliminate imports or require() calls behind runtime
// `Platform.OS === 'ios'` guards, so the widget layouts, SwiftUI bindings, and
// ActivityKit sink would otherwise ship in every Android bundle. On Android,
// resolve them to an empty module. `system-switch.ts` stays resolvable because
// the notifications and follow UI call `liveActivitiesAllowedBySystem()`, which
// returns false on Android without touching `expo-widgets`.
const GLANCEABLE_IOS_DIR = resolveRealPath(path.resolve(__dirname, 'src/glanceable-ios'));
const IOS_ONLY_WIDGET_PACKAGES = ['expo-widgets', '@expo/ui/swift-ui'];
function resolveRealPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}
function isIosOnlyWidgetPackage(moduleName) {
  return IOS_ONLY_WIDGET_PACKAGES.some(
    pkg => moduleName === pkg || moduleName.startsWith(`${pkg}/`)
  );
}
function isIosOnlyGlanceableFile(filePath) {
  const realPath = resolveRealPath(filePath);
  if (!realPath.startsWith(`${GLANCEABLE_IOS_DIR}${path.sep}`)) {
    return false;
  }
  return path.relative(GLANCEABLE_IOS_DIR, realPath) !== 'system-switch.ts';
}
// Android widget and Live Update modules have no iOS implementation:
// `react-native-android-widget` is an Android-only native package, and the
// `src/glanceable-android/` sink/widget/task/follow modules depend on it. Even
// inside runtime `Platform.OS === 'android'` branches and try/catch blocks,
// Metro statically resolves literal require() specifiers and bundles the whole
// graph into iOS builds. Resolve them to empty modules on iOS. `live-update.ts`
// stays resolvable: it is imported cross-platform for isDeviceLocked() and
// getDndAccessGranted(), carries no widget dependency, and returns its iOS
// no-op values when the Android native module is absent.
const GLANCEABLE_ANDROID_PKG = 'react-native-android-widget';
const GLANCEABLE_ANDROID_DIR = path.resolve(__dirname, 'src/glanceable-android');
const GLANCEABLE_ANDROID_LIVE_UPDATE = path.join(GLANCEABLE_ANDROID_DIR, 'live-update.ts');

function isAndroidOnlyGlanceableModule(filePath) {
  if (filePath === GLANCEABLE_ANDROID_LIVE_UPDATE) return false;
  const relativePath = path.relative(GLANCEABLE_ANDROID_DIR, filePath);
  return relativePath !== '' && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
}
// The MCP SDK's OAuth client imports `pkce-challenge`, which reads Web Crypto
// (`crypto.subtle`, `crypto.getRandomValues`) that Hermes does not have. Resolve
// it to the same API built on expo-crypto instead of installing a global.
const PKCE_SHIM = path.resolve(__dirname, 'src/lib/chat/remote-mcp-pkce.ts');
const upstreamResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === MATERIAL_SYMBOLS_PKG || moduleName.startsWith(`${MATERIAL_SYMBOLS_PKG}/`)) {
    return { type: 'empty' };
  }
  if (platform === 'android' && isIosOnlyWidgetPackage(moduleName)) {
    return { type: 'empty' };
  }
  if (moduleName === 'pkce-challenge') {
    return { type: 'sourceFile', filePath: PKCE_SHIM };
  }
  if (
    platform === 'ios' &&
    (moduleName === GLANCEABLE_ANDROID_PKG || moduleName.startsWith(`${GLANCEABLE_ANDROID_PKG}/`))
  ) {
    return { type: 'empty' };
  }
  const catalogAsset = resolveCatalogAsset(context, moduleName);
  if (catalogAsset) return catalogAsset;
  const resolve = upstreamResolveRequest || context.resolveRequest;
  const resolution = resolve(context, moduleName, platform);
  if (
    (platform === 'android' &&
      resolution?.type === 'sourceFile' &&
      typeof resolution.filePath === 'string' &&
      isIosOnlyGlanceableFile(resolution.filePath)) ||
    (platform === 'ios' &&
      resolution?.type === 'sourceFile' &&
      typeof resolution.filePath === 'string' &&
      isAndroidOnlyGlanceableModule(resolution.filePath))
  ) {
    return { type: 'empty' };
  }
  return resolution;
};

module.exports = withNativewind(config, { inlineVariables: false });

// Learn more https://docs.expo.io/guides/customizing-metro
const path = require('node:path');
const { getSentryExpoConfig } = require('@sentry/react-native/metro');
const { withNativewind } = require('nativewind/metro');

const monorepoRoot = path.resolve(__dirname, '../..');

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

// Bundle vendored text assets (the Mermaid script in `assets/vendor/`) as files,
// not as modules: the diagram page reads and inlines it at runtime.
config.resolver.assetExts.push('txt');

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
  if (moduleName === 'pkce-challenge') {
    return { type: 'sourceFile', filePath: PKCE_SHIM };
  }
  if (
    platform === 'ios' &&
    (moduleName === GLANCEABLE_ANDROID_PKG || moduleName.startsWith(`${GLANCEABLE_ANDROID_PKG}/`))
  ) {
    return { type: 'empty' };
  }
  const resolve = upstreamResolveRequest || context.resolveRequest;
  const resolution = resolve(context, moduleName, platform);
  if (
    platform === 'ios' &&
    resolution.type === 'sourceFile' &&
    isAndroidOnlyGlanceableModule(resolution.filePath)
  ) {
    return { type: 'empty' };
  }
  return resolution;
};

module.exports = withNativewind(config, { inlineVariables: false });

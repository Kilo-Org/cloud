// Pins the iOS Metro resolution exclusions for Android-only widget and Live
// Update modules. Metro statically resolves literal require() specifiers even
// inside runtime `Platform.OS === 'android'` branches, so the resolver must
// replace those modules with empty modules on iOS while keeping the
// cross-platform `live-update.ts` module and all Android resolutions intact.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// `react-native-css`'s Metro plugin writes `nativewind-env.d.ts` relative to the cwd.
process.chdir(appDir);

const appRequire = createRequire(path.join(appDir, 'package.json'));
const config = appRequire(path.join(appDir, 'metro.config.js'));

function loadMetroResolver() {
  const candidates: Array<ReturnType<typeof createRequire>> = [];
  try {
    candidates.push(createRequire(appRequire.resolve('metro')));
  } catch {}
  candidates.push(appRequire);
  for (const candidate of candidates) {
    try {
      return candidate('metro-resolver');
    } catch {}
  }
  throw new Error('Cannot load metro-resolver: neither it nor its `metro` host resolves.');
}

const { resolve: defaultResolve } = loadMetroResolver();

const androidWidgetPackage = 'react-native-android-widget';
const androidDir = path.join(appDir, 'src/glanceable-android');
const liveUpdatePath = path.join(androidDir, 'live-update.ts');
const notificationsOrigin = path.join(appDir, 'src/lib/notifications.ts');
const androidOrigin = path.join(androidDir, 'active-agents-widget.tsx');

const androidOnlyModules = [
  'register',
  'approve-task',
  'android-sink',
  'session-follow',
  'session-follow-storage',
  'widget-render',
  'widget-props',
  'active-agents-widget',
  'notification-card',
  'ongoing-notification',
];

function fileSystemLookup(filePath: string) {
  try {
    const realPath = realpathSync.native(filePath);
    const type = statSync(realPath).isDirectory() ? 'd' : 'f';
    return { exists: true, realPath, type };
  } catch {
    return { exists: false };
  }
}

function readPackageJson(packageJsonPath: string) {
  try {
    return JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  } catch {
    return null;
  }
}

function getPackageForModule(absolutePath: string) {
  let dir = path.dirname(absolutePath);
  for (;;) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (existsSync(packageJsonPath)) {
      const packageJson = readPackageJson(packageJsonPath);
      if (packageJson === null) return null;
      return {
        rootPath: dir,
        packageJson,
        packageRelativePath: path.relative(dir, absolutePath),
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const context = {
  ...config.resolver,
  allowHaste: false,
  assetExts: [...config.resolver.assetExts],
  customResolverOptions: {},
  doesFileExist: (filePath: string) => {
    try {
      return statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  fileSystemLookup,
  getPackage: (packageJsonPath: string) => readPackageJson(packageJsonPath),
  getPackageForModule,
  mainFields: config.resolver.resolverMainFields,
  platforms: new Set(config.resolver.platforms ?? ['ios', 'android', 'native', 'web']),
  preferNativePlatform: true,
  projectRoot: config.projectRoot,
  redirectModulePath: (modulePath: string) => modulePath,
  resolveAsset: () => null,
  sourceExts: [...config.resolver.sourceExts],
  unstable_logWarning: () => {},
};

function resolveFrom(originModulePath: string, specifier: string, platform: 'ios' | 'android') {
  const resolver = config.resolver.resolveRequest;
  if (typeof resolver === 'function') {
    return resolver(
      { ...context, originModulePath, resolveRequest: defaultResolve },
      specifier,
      platform
    );
  }
  return defaultResolve({ ...context, originModulePath }, specifier, platform);
}

describe('Metro iOS Android-only module exclusions', () => {
  it('resolves react-native-android-widget to an empty module on iOS only', () => {
    expect(resolveFrom(notificationsOrigin, androidWidgetPackage, 'ios')).toEqual({
      type: 'empty',
    });
    expect(resolveFrom(notificationsOrigin, `${androidWidgetPackage}/jsx-runtime`, 'ios')).toEqual({
      type: 'empty',
    });

    const androidResolution = resolveFrom(notificationsOrigin, androidWidgetPackage, 'android');
    expect(androidResolution.type).toBe('sourceFile');
  });

  it('resolves Android-only glanceable-android modules to empty modules on iOS', () => {
    for (const moduleName of androidOnlyModules) {
      expect(resolveFrom(androidOrigin, `./${moduleName}`, 'ios'), moduleName).toEqual({
        type: 'empty',
      });
    }
    expect(resolveFrom(notificationsOrigin, '../glanceable-android/register', 'ios')).toEqual({
      type: 'empty',
    });
    expect(
      resolveFrom(notificationsOrigin, '../glanceable-android/session-follow-storage', 'ios')
    ).toEqual({ type: 'empty' });
  });

  it('keeps glanceable-android/live-update.ts resolvable on iOS', () => {
    const resolution = resolveFrom(androidOrigin, './live-update', 'ios');
    expect(resolution.type).toBe('sourceFile');
    if (resolution.type === 'sourceFile') {
      expect(path.resolve(resolution.filePath)).toBe(liveUpdatePath);
    }
  });

  it('resolves every Android-only module normally on Android', () => {
    const packageResolution = resolveFrom(notificationsOrigin, androidWidgetPackage, 'android');
    expect(packageResolution.type).toBe('sourceFile');

    for (const moduleName of androidOnlyModules) {
      expect(resolveFrom(androidOrigin, `./${moduleName}`, 'android').type, moduleName).toBe(
        'sourceFile'
      );
    }
    expect(resolveFrom(androidOrigin, './live-update', 'android').type).toBe('sourceFile');
  });
});

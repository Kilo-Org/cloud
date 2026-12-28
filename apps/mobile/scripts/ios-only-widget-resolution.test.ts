// Verifies the Android-only empty-module resolution in metro.config.js keeps
// iOS-only widget and Live Activity modules out of Android bundles while
// leaving iOS resolution and `system-switch.ts` untouched.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appRequire = createRequire(path.join(appDir, 'package.json'));

type MetroConfig = { resolver: Record<string, unknown>; projectRoot: string };

function loadMetroConfig(): MetroConfig {
  // `react-native-css`'s Metro plugin writes `nativewind-env.d.ts` relative to the cwd.
  const previousCwd = process.cwd();
  process.chdir(appDir);
  try {
    return appRequire(path.join(appDir, 'metro.config.js')) as MetroConfig;
  } finally {
    process.chdir(previousCwd);
  }
}

const config = loadMetroConfig();

// `metro-resolver` is not a direct dependency: load the copy `metro` resolves,
// so the guard runs the resolver the bundle is built with.
function loadMetroResolver(): {
  resolve: (
    context: Record<string, unknown>,
    moduleName: string,
    platform: string
  ) => { type: string; filePath?: string };
} {
  const candidates: Array<ReturnType<typeof createRequire>> = [];
  try {
    candidates.push(createRequire(appRequire.resolve('metro')));
  } catch {}
  candidates.push(appRequire);
  for (const candidate of candidates) {
    try {
      return candidate('metro-resolver') as {
        resolve: (
          context: Record<string, unknown>,
          moduleName: string,
          platform: string
        ) => { type: string; filePath?: string };
      };
    } catch {}
  }
  throw new Error('Cannot load metro-resolver: neither it nor its `metro` host resolves.');
}

const { resolve } = loadMetroResolver();

// Mirrors `createModuleResolver` in Metro's DependencyGraph: the fields the
// resolver reads, backed by the real file system and package lookups.
const packageCache = new Map<string, Record<string, unknown> | null>();
function readPackageJson(packageJsonPath: string) {
  if (!packageCache.has(packageJsonPath)) {
    let packageJson: Record<string, unknown> | null = null;
    try {
      packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as Record<string, unknown>;
    } catch {}
    packageCache.set(packageJsonPath, packageJson);
  }
  return packageCache.get(packageJsonPath);
}
function getPackageForModule(absolutePath: string) {
  let dir = path.dirname(absolutePath);
  for (;;) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      const packageJson = readPackageJson(packageJsonPath);
      if (packageJson === null) return null;
      return { rootPath: dir, packageJson, packageRelativePath: path.relative(dir, absolutePath) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
function fileSystemLookup(filePath: string) {
  try {
    const realPath = fs.realpathSync.native(filePath);
    const type = fs.statSync(realPath).isDirectory() ? 'd' : 'f';
    return { exists: true, realPath, type };
  } catch {
    return { exists: false };
  }
}

const resolver = config.resolver;
const context = {
  ...resolver,
  allowHaste: false,
  assetExts: new Set(resolver.assetExts as string[]),
  customResolverOptions: {},
  doesFileExist: (filePath: string) => {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  fileSystemLookup,
  getPackage: (packageJsonPath: string) => readPackageJson(packageJsonPath),
  getPackageForModule,
  mainFields: resolver.resolverMainFields,
  platforms: new Set(
    (resolver.platforms as string[] | undefined) ?? ['ios', 'android', 'native', 'web']
  ),
  preferNativePlatform: true,
  projectRoot: config.projectRoot,
  redirectModulePath: (modulePath: string) => modulePath,
  resolveAsset: () => null,
  sourceExts: resolver.sourceExts as string[],
  unstable_logWarning: () => {},
};

type Resolution = { type: string; filePath?: string };
type ResolveRequest = (
  context: Record<string, unknown>,
  moduleName: string,
  platform: string
) => Resolution;

const originModulePath = path.join(appDir, 'src/app/_layout.tsx');
const configResolveRequest = config.resolver.resolveRequest as ResolveRequest | undefined;
function resolveFrom(specifier: string, platform: 'android' | 'ios'): Resolution {
  if (configResolveRequest === undefined) {
    throw new Error('metro.config.js did not define resolver.resolveRequest.');
  }
  // Call the configured resolver directly, passing the base resolver as the
  // fallback exactly as Metro's module graph does.
  return configResolveRequest(
    { ...context, originModulePath, resolveRequest: resolve },
    specifier,
    platform
  );
}

const ANDROID_EMPTY_SPECIFIERS = [
  'expo-widgets',
  'expo-widgets/build/Widgets',
  '@expo/ui/swift-ui',
  '@expo/ui/swift-ui/modifiers',
  '../glanceable-ios/register',
  '../glanceable-ios/widget-actions',
  '../glanceable-ios/session-live-activity',
  '../glanceable-ios/widget-logo',
];

const IOS_RESOLVABLE_SPECIFIERS = [
  'expo-widgets',
  '@expo/ui/swift-ui',
  '@expo/ui/swift-ui/modifiers',
  '../glanceable-ios/register',
  '../glanceable-ios/widget-actions',
  '../glanceable-ios/session-live-activity',
  '../glanceable-ios/widget-logo',
  '../glanceable-ios/system-switch',
];

describe('iOS-only widget resolution', () => {
  it.each(ANDROID_EMPTY_SPECIFIERS)('resolves %s to an empty module on Android', specifier => {
    expect(resolveFrom(specifier, 'android')).toEqual({ type: 'empty' });
  });

  it('keeps system-switch.ts resolvable on Android', () => {
    const resolution = resolveFrom('../glanceable-ios/system-switch', 'android');
    expect(resolution.type).toBe('sourceFile');
    expect(resolution.filePath).toBe(
      fs.realpathSync(path.join(appDir, 'src/glanceable-ios/system-switch.ts'))
    );
  });

  it.each(IOS_RESOLVABLE_SPECIFIERS)('keeps %s resolved normally on iOS', specifier => {
    const resolution = resolveFrom(specifier, 'ios');
    expect(resolution.type).toBe('sourceFile');
  });
});

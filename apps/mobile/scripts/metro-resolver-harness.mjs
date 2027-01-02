// Shared harness for exercising the app's real Metro resolver configuration.
//
// `metro-resolver` is not a direct dependency, so the harness loads the copy
// `metro` resolves and builds the same ResolutionContext Metro's module graph
// constructs, backed by the real file system and cached package lookups.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const appRequire = createRequire(path.join(appDir, 'package.json'));

function loadMetroConfig() {
  // `react-native-css`'s Metro plugin writes `nativewind-env.d.ts` relative to the cwd.
  const previousCwd = process.cwd();
  process.chdir(appDir);
  try {
    return appRequire(path.join(appDir, 'metro.config.js'));
  } finally {
    process.chdir(previousCwd);
  }
}

function loadMetroResolver() {
  const candidates = [];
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

export const config = loadMetroConfig();
const { resolve: defaultResolve } = loadMetroResolver();

const packageCache = new Map();
export function readPackageJson(packageJsonPath) {
  if (!packageCache.has(packageJsonPath)) {
    let packageJson = null;
    try {
      packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    } catch {}
    packageCache.set(packageJsonPath, packageJson);
  }
  return packageCache.get(packageJsonPath);
}

function getPackageForModule(absolutePath) {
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

function fileSystemLookup(filePath) {
  try {
    const realPath = fs.realpathSync.native(filePath);
    const type = fs.statSync(realPath).isDirectory() ? 'd' : 'f';
    return { exists: true, realPath, type };
  } catch {
    return { exists: false };
  }
}

const context = {
  ...config.resolver,
  allowHaste: false,
  assetExts: new Set(config.resolver.assetExts),
  customResolverOptions: {},
  doesFileExist: filePath => {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  fileSystemLookup,
  getPackage: packageJsonPath => readPackageJson(packageJsonPath),
  getPackageForModule,
  mainFields: config.resolver.resolverMainFields,
  platforms: new Set(config.resolver.platforms ?? ['ios', 'android', 'native', 'web']),
  preferNativePlatform: true,
  projectRoot: config.projectRoot,
  redirectModulePath: modulePath => modulePath,
  resolveAsset: () => null,
  sourceExts: [...config.resolver.sourceExts],
  unstable_logWarning: () => {},
};

export function resolveFrom(originModulePath, specifier, platform) {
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

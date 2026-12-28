// Pins the Metro asset redirection for non-English localization catalogs.
// Every non-English `require('./locales/<tag>.json')` originating from
// `src/i18n/catalogs.ts` must resolve to the generated `.txt` asset on both
// platforms, while English and all other importers keep the JSON source files.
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

const catalogsModule = path.join(appDir, 'src', 'i18n', 'catalogs.ts');
const localesDir = path.join(appDir, 'src', 'i18n', 'locales');
const generatedDir = path.join(appDir, 'assets', 'generated', 'i18n');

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
  assetExts: new Set(config.resolver.assetExts),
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

function nonEnglishCatalogTags(): string[] {
  const source = readFileSync(catalogsModule, 'utf8');
  const tags: string[] = [];
  for (const match of source.matchAll(/require\('\.\/locales\/([A-Za-z0-9-]+)\.json'\)/g)) {
    const tag = match[1];
    if (tag && tag !== 'en') tags.push(tag);
  }
  return tags;
}

describe('Metro non-English i18n catalog assets', () => {
  it('resolves every non-English catalog to its generated txt asset on iOS and Android', () => {
    expect(config.resolver.assetExts).toContain('txt');
    expect(config.resolver.sourceExts).not.toContain('txt');

    const tags = nonEnglishCatalogTags();
    expect(tags).toHaveLength(86);

    for (const tag of tags) {
      const expectedAssetPath = path.join(generatedDir, `${tag}.txt`);
      for (const platform of ['ios', 'android'] as const) {
        expect(
          resolveFrom(catalogsModule, `./locales/${tag}.json`, platform),
          `${tag} on ${platform}`
        ).toEqual({ type: 'sourceFile', filePath: expectedAssetPath });
      }

      expect(existsSync(expectedAssetPath), expectedAssetPath).toBe(true);
      const sourceJson = JSON.parse(
        readFileSync(path.join(localesDir, `${tag}.json`), 'utf8')
      ) as unknown;
      expect(readFileSync(expectedAssetPath, 'utf8'), `${tag} content`).toBe(
        JSON.stringify(sourceJson)
      );
    }
  });

  it('keeps en.json as a source module and never emits an en.txt asset', () => {
    expect(resolveFrom(catalogsModule, './locales/en.json', 'ios')).toEqual({
      type: 'sourceFile',
      filePath: path.join(localesDir, 'en.json'),
    });
    expect(existsSync(path.join(generatedDir, 'en.txt'))).toBe(false);
  });

  it('leaves non-catalogs.ts importers resolving the JSON source files', () => {
    const toolingOrigin = path.join(appDir, 'src', 'i18n', 'catalog-parity.test.ts');
    expect(resolveFrom(toolingOrigin, './locales/hi.json', 'ios')).toEqual({
      type: 'sourceFile',
      filePath: path.join(localesDir, 'hi.json'),
    });
    expect(resolveFrom(toolingOrigin, './locales/en.json', 'android')).toEqual({
      type: 'sourceFile',
      filePath: path.join(localesDir, 'en.json'),
    });
  });
});

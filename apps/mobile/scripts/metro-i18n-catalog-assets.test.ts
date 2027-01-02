// Pins the Metro asset redirection for non-English localization catalogs.
// Every non-English `require('./locales/<tag>.json')` originating from
// `src/i18n/catalogs.ts` must resolve to the generated `.txt` asset on both
// platforms, while English and all other importers keep the JSON source files.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { appDir, config, resolveFrom } from './metro-resolver-harness.mjs';

const catalogsModule = path.join(appDir, 'src', 'i18n', 'catalogs.ts');
const localesDir = path.join(appDir, 'src', 'i18n', 'locales');
const generatedDir = path.join(appDir, 'assets', 'generated', 'i18n');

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

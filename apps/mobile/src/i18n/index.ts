import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { type BackendModule, createInstance, type ReadCallback } from 'i18next';
import { initReactI18next } from 'react-i18next';

import { CATALOG_LOADERS } from './catalogs';
import { isSupportedLanguage } from './languages';
import { isCatalogAssetId, readCatalogAssetAsync } from './load-catalog';
import en from './locales/en.json';

/**
 * Loads one catalog on demand. English is bundled into the instance below, so
 * a cold start parses one catalog; every other language is read and parsed the
 * first time the user selects it. Metro redirects non-English loaders to
 * bundled `.txt` assets read asynchronously, while Node/Vitest loaders still
 * return parsed JSON synchronously.
 */
export const lazyCatalogBackend: BackendModule = {
  type: 'backend',
  init: () => undefined,
  read: (language: string, _namespace: string, callback: ReadCallback) => {
    if (!isSupportedLanguage(language)) {
      callback(new Error(`unsupported language: ${language}`), false);
      return;
    }
    try {
      const entry = CATALOG_LOADERS[language]();
      if (isCatalogAssetId(entry)) {
        // Pass both handlers to `.then` so a throw inside the fulfillment
        // callback never reaches the rejection handler and calls back twice.
        // oxlint-disable-next-line promise/prefer-await-to-then -- i18next's backend contract is callback-based.
        void readCatalogAssetAsync(entry).then(
          // oxlint-disable-next-line promise/always-return -- the backend result must be delivered through its callback.
          catalog => {
            // oxlint-disable-next-line promise/no-callback-in-promise -- the backend result must be delivered through i18next's callback.
            callback(null, catalog);
          },
          // oxlint-disable-next-line promise/always-return, typescript/use-unknown-in-catch-callback-variable -- the backend failure must be delivered through its callback.
          (error: unknown) => {
            // oxlint-disable-next-line promise/no-callback-in-promise -- the backend failure must be delivered through i18next's callback.
            callback(error instanceof Error ? error : new Error(String(error)), false);
          }
        );
        return;
      }
      callback(null, entry);
    } catch (error) {
      callback(error as Error, false);
    }
  },
};

export const i18n = createInstance();

void i18n
  .use(lazyCatalogBackend)
  .use(initReactI18next)
  .init({
    // English only: the fallback must never wait on a load.
    resources: { en: { translation: en } },
    partialBundledLanguages: true,
    lng: 'en',
    fallbackLng: 'en',
    interpolation: { escapeValue: false, defaultVariables: { supportEmail: SUPPORT_EMAIL } },
    initAsync: false,
    returnNull: false,
  });

/** The active language tag as a plain value, for effect/memo dependencies that
 * re-resolve captured copy when the app language changes. */
export function getLanguageSnapshot(): string {
  return i18n.language;
}

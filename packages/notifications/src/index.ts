/**
 * The root entry re-exports only schemas and pure helpers. Locale-backed push
 * copy lives on `@kilocode/notifications/i18n`, so importing a schema never
 * loads the catalogs or initializes i18next.
 */
export * from './schemas';

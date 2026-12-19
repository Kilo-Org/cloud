/**
 * The locale-backed entry, `@kilocode/notifications/i18n`: push translation and
 * localized push copy. Kept out of the root barrel so schema-only consumers do
 * not bundle the locale catalogs or initialize i18next at module load.
 */
export * from './i18n';
export * from './push-copy';
export * from './push-params';

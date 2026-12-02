import type en from '@/i18n/locales/en.json';

/**
 * Every catalog key a translated-at-render auth error may carry. Derived from
 * the English catalog's `authErrors` section, so a typo or a key the catalog
 * dropped is a compile error instead of a raw key rendered to the user.
 */
type AuthErrorsSection = (typeof en)['authErrors'];
export type AuthErrorMessageKey = `authErrors.${keyof AuthErrorsSection & string}`;

/** Client-side code for a retryable failure to rebuild device attestation. */
export const ADMISSION_RECOVERY_FAILED = 'ADMISSION_RECOVERY_FAILED';

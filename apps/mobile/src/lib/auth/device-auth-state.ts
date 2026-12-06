import { type AuthErrorMessageKey } from '@/lib/auth/auth-error-messages';

/**
 * A device-auth error stored untranslated. Every device-auth error is a catalog
 * key, so the screen translates it at render and a language switch re-renders
 * the banner in the new language.
 */
export type DeviceAuthError = { kind: 'key'; key: AuthErrorMessageKey };

export function deviceAuthErrorKey(key: AuthErrorMessageKey): DeviceAuthError {
  return { kind: 'key', key };
}

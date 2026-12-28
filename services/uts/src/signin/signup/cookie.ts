import { UTS_PENDING_SIGNUP_LIFETIME_SECONDS } from '@kilocode/uts-contracts';

/**
 * The create card's browser binder: one `__Host-` cookie named after the pending sign-up's id,
 * holding the secret whose SHA-256 the row stores. The card's POST presents it, so a card URL
 * carried to another browser (login CSRF) creates nothing. `SameSite=Lax` suits the card's own
 * same-origin form post; the provider flows' `None` binder is not used here.
 */

const MAX_AGE_SECONDS = UTS_PENDING_SIGNUP_LIFETIME_SECONDS;

/** The cookie's name: 16 hexadecimal digits of the pending id, like a flow cookie's. */
export function signUpCookieName(id: string): string {
  return `__Host-uts_signup_${id.replaceAll('-', '').slice(0, 16)}`;
}

export function signUpCookie(id: string, secret: string): string {
  return `${signUpCookieName(id)}=${secret}; Path=/; Max-Age=${MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Lax`;
}

export function clearedSignUpCookie(id: string): string {
  return `${signUpCookieName(id)}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

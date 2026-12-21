export const TURNSTILE_VERIFICATION_COOKIE_NAME = 'turnstile_jwt';

/**
 * How long one Turnstile verification admits sign-in requests: the lifetime of the
 * verification cookie the route mints. The sign-in form asks for a fresh verification
 * before a choice made after this lifetime, rather than sending a request the server refuses.
 */
export const TURNSTILE_VERIFICATION_TTL_SECONDS = 10 * 60;

/**
 * How long one Turnstile verification admits sign-in requests: the lifetime of the
 * `turnstile_jwt` the verification mints. The sign-in form asks for a fresh verification before
 * a choice made after this lifetime, rather than sending a request the server refuses.
 */
export const TURNSTILE_VERIFICATION_TTL_SECONDS = 10 * 60;

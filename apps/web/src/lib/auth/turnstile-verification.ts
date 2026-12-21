/**
 * How long one Turnstile verification admits sign-in requests: the lifetime of the
 * `turnstile_jwt` the verification mints. The sign-in form asks for a fresh verification before
 * a choice made after this lifetime, rather than sending a request the server refuses.
 */
export const TURNSTILE_VERIFICATION_TTL_SECONDS = 10 * 60;

/** Actions the verification endpoint may mint into a `turnstile_jwt`. */
export const TURNSTILE_MINT_ACTIONS = ['sso-discovery', 'magic-link', 'oauth'] as const;

export type TurnstileMintAction = (typeof TURNSTILE_MINT_ACTIONS)[number];

/**
 * Actions a `turnstile_jwt` may carry: the minted actions plus `post-discovery`, which the
 * discovery route issues when it narrows a verified token to a choice between magic link and
 * OAuth. Only a `magic-link` or `oauth` step accepts `post-discovery`.
 */
export type TurnstileAction = TurnstileMintAction | 'post-discovery';

import { STS_UTS_SIGNUP_JA4_WRITE } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';

/**
 * Web's server-to-server registration of the browser's Vercel JA4 TLS fingerprint for one
 * `kilo-web` authorization transaction (`POST /internal/signup-ja4`).
 *
 * The browser URL stays unchanged; UTS binds the signal to the transaction tuple on `/authorize`
 * and copies it onto the pending sign-up row after identity proof so Bouncer receives the client's
 * JA4 on UTS-hosted sign-ups.
 */
export const UTS_SIGNUP_JA4_PATH = '/internal/signup-ja4';

/** Exact STS scope for `POST /internal/signup-ja4`; audience is `uts`, workload `web` only. */
export const UTS_SIGNUP_JA4_SCOPE = STS_UTS_SIGNUP_JA4_WRITE.scope;

/** Hard byte cap on the JSON request body. */
export const UTS_SIGNUP_JA4_MAX_BODY_BYTES = 512;

/** 43-character unpadded base64url (256-bit `state` and SHA-256 S256 `code_challenge`). */
export const UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE = /^[A-Za-z0-9_-]{43}$/;

/** Canonical lowercase JA4 digest admitted by Bouncer and UTS sign-up creation. */
export const UTS_SIGNUP_JA4_DIGEST_RE = /^[a-z0-9_]{1,128}$/;

export const UtsSignupJa4RequestSchema = z.strictObject({
  state: z.string().regex(UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE),
  code_challenge: z.string().regex(UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE),
  ja4: z.string().regex(UTS_SIGNUP_JA4_DIGEST_RE),
});
export type UtsSignupJa4Request = z.infer<typeof UtsSignupJa4RequestSchema>;

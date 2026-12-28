import { STS_UTS_SIGNUP_JA4_WRITE } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { KILO_WEB_CLIENT_ID } from './client-ids';
import { firstPartyClient } from './clients';
import type { UtsEnvironment } from './environment';
import { UTS_SIGN_IN_FLOW_LIFETIME_SECONDS } from './signin';

/** A signup JA4 signal lives as long as the sign-in flow that registered it. */
export const UTS_SIGNUP_JA4_LIFETIME_SECONDS = UTS_SIGN_IN_FLOW_LIFETIME_SECONDS;

/** How long an unbound signup JA4 signal may still bind to a browser. */
export const UTS_SIGNUP_JA4_BIND_WINDOW_SECONDS = 60;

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

/** The single `kilo-web` callback UTS registers for `environment`, or undefined. */
export function kiloWebSignupJa4Callback(environment: UtsEnvironment): string | undefined {
  const client = firstPartyClient(KILO_WEB_CLIENT_ID);
  if (client?.kind !== 'confidential_web') return undefined;
  const callbacks = client.redirectUris[environment];
  return callbacks.length === 1 ? callbacks[0] : undefined;
}

export type UtsSignupJa4Transaction = {
  state: string;
  codeChallenge: string;
};

function singleParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/**
 * The one accepted `kilo-web` authorize transaction tuple: exactly one `client_id=kilo-web`,
 * `redirect_uri=callback`, `code_challenge_method=S256`, and well-formed single `state` and
 * `code_challenge` values. Absent, repeated, empty and malformed values all answer null.
 */
export function signupJa4TransactionOf(
  params: URLSearchParams,
  callback: string
): UtsSignupJa4Transaction | null {
  if (singleParam(params, 'client_id') !== KILO_WEB_CLIENT_ID) return null;
  if (singleParam(params, 'redirect_uri') !== callback) return null;
  if (singleParam(params, 'code_challenge_method') !== 'S256') return null;
  const state = singleParam(params, 'state');
  const codeChallenge = singleParam(params, 'code_challenge');
  if (
    state === null ||
    codeChallenge === null ||
    !UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(state) ||
    !UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(codeChallenge)
  ) {
    return null;
  }
  return { state, codeChallenge };
}

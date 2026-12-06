import {
  KILO_MOBILE_CLIENT_ID,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  UTS_TOKEN_PATH,
  UTS_GRANT_TYPES,
  UTS_MAX_TOKENS_PER_CALL,
  UtsNativeChallengeResponseSchema,
  type UtsNativeChallengeResponse,
  UtsNativeEmailStartResponseSchema,
  UtsNativeSignInErrorBodySchema,
  UtsNativeTokenResponseSchema,
  type UtsNativeTokenRequest,
} from '@kilocode/uts-contracts';
import { Platform } from 'react-native';

import { addUtsAttestation } from './uts-attestation';
import { MOBILE_UTS_REDIRECT, mobileUtsConfig, PROFILE_SCOPE } from './uts-config';
import { createDpopKey, dpopThumbprint, randomOAuthValue, sha256Base64url } from './uts-dpop';
import { MobileUtsError } from './uts-error';
import {
  readScopedTokens,
  refreshGrantSchema,
  requestUtsTokens,
  revokeMobileGrant,
  tokenSelection,
} from './uts-protocol';
import { type MobileUtsSession } from './uts-session';

/** The proof a completed platform ceremony hands back, keyed by its sign-in method. */
export type NativeSignInProof =
  | { method: 'apple' | 'google'; idToken: string }
  | { method: 'email_otp'; email: string; code: string }
  | { method: 'passkey'; response: Record<string, unknown> };

const endpointDeadlineMs = 15_000;

async function postJson<T>(
  path: string,
  body: unknown,
  parse: (value: unknown) => T
): Promise<T> {
  const { issuer } = mobileUtsConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, endpointDeadlineMs);
  try {
    const response = await fetch(issuer + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const refusal = UtsNativeSignInErrorBodySchema.safeParse(value);
      throw new MobileUtsError(refusal.success ? refusal.data.error : 'request_failed');
    }
    return parse(value);
  } finally {
    clearTimeout(timer);
  }
}

/** `POST /signin/native/email/start`: send the six-digit sign-in code to an address. */
export async function startNativeEmailSignIn(email: string): Promise<void> {
  await postJson(
    UTS_NATIVE_EMAIL_START_PATH,
    { client_id: KILO_MOBILE_CLIENT_ID, email },
    value => UtsNativeEmailStartResponseSchema.parse(value)
  );
}

/**
 * `POST /signin/native/challenge`: the nonce Apple or Google embeds in its ID token, or the
 * WebAuthn options the passkey authenticator answers.
 */
export function requestNativeChallenge(
  method: 'apple' | 'google' | 'passkey'
): Promise<UtsNativeChallengeResponse> {
  return postJson(
    UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
    { client_id: KILO_MOBILE_CLIENT_ID, method },
    value => UtsNativeChallengeResponseSchema.parse(value)
  );
}

function initialScopes(scopes: readonly string[]): string[] {
  // One token response carries at most `UTS_MAX_TOKENS_PER_CALL` tokens. The code is exchanged
  // for the profile token the restore reads plus as many others as fit; the grant holds every
  // consented scope and the rest are minted lazily by refresh (`mobileAccessToken`).
  return [
    PROFILE_SCOPE,
    ...scopes.filter(scope => scope !== PROFILE_SCOPE).slice(0, UTS_MAX_TOKENS_PER_CALL - 1),
  ];
}

function authorizationBody(method: NativeSignInProof['method']) {
  const { scopes } = mobileUtsConfig();
  // The widget scope is part of the grant when the device can hold its key; the widget exchange
  // names it explicitly later, so the sign-in only needs the app's own scopes.
  return {
    method,
    client_id: KILO_MOBILE_CLIENT_ID,
    redirect_uri: MOBILE_UTS_REDIRECT,
    scope: [...scopes],
    resource: [
      ...new Set(
        scopes.map(scope => {
          const audience = scope.split(':')[0] ?? '';
          return `urn:kilo:service:${audience}`;
        })
      ),
    ],
  };
}

/**
 * Finish a native sign-in: bind the proof to a fresh PKCE verifier and DPoP key, settle it for the
 * authorization code the issuer returns, and exchange that code for the grant's tokens exactly as
 * the browser sign-in does (attested, DPoP-bound).
 */
export async function completeNativeSignIn(
  proof: NativeSignInProof,
  challenge: UtsNativeChallengeResponse | undefined,
  signal: AbortSignal
): Promise<MobileUtsSession | null> {
  const { scopes } = mobileUtsConfig();
  if (signal.aborted) {
    return null;
  }
  const [key, verifier, state] = await Promise.all([
    createDpopKey(),
    randomOAuthValue(),
    randomOAuthValue(),
  ]);
  const [codeChallenge, jkt] = await Promise.all([sha256Base64url(verifier), dpopThumbprint(key)]);
  const common = {
    ...authorizationBody(proof.method),
    code_challenge: codeChallenge,
    dpop_jkt: jkt,
    state,
  };
  const request: UtsNativeTokenRequest =
    proof.method === 'passkey'
      ? {
          ...common,
          method: 'passkey',
          response: proof.response,
        }
      : proof.method === 'email_otp'
        ? {
            ...common,
            method: 'email_otp',
            email: proof.email,
            code: proof.code,
          }
        : {
            ...common,
            method: proof.method,
            challenge_id:
              challenge?.method === proof.method ? challenge.challenge_id : missingChallenge(),
            challenge:
              challenge?.method === proof.method ? challenge.challenge : missingChallenge(),
            id_token: proof.idToken,
          };
  const { code } = await postJson(UTS_NATIVE_SIGNIN_TOKEN_PATH, request, value =>
    UtsNativeTokenResponseSchema.parse(value)
  );
  if (signal.aborted) {
    return null;
  }
  return exchangeNativeCode({ key, verifier, code, scopes, signal });
}

function missingChallenge(): never {
  throw new MobileUtsError('invalid_request');
}

/** Exchange one native authorization code at `POST /token`, attested and DPoP-bound. */
export async function exchangeNativeCode(input: {
  key: string;
  verifier: string;
  code: string;
  scopes: readonly string[];
  signal: AbortSignal;
}): Promise<MobileUtsSession | null> {
  const exchanged = initialScopes(input.scopes);
  const form = tokenSelection(exchanged);
  form.set('grant_type', UTS_GRANT_TYPES.authorizationCode);
  form.set('redirect_uri', MOBILE_UTS_REDIRECT);
  form.set('code', input.code);
  form.set('code_verifier', input.verifier);
  form.set('device_platform', Platform.OS);
  const attestation = await addUtsAttestation(form, input.code);
  if (input.signal.aborted) {
    return null;
  }
  let response;
  try {
    response = await requestUtsTokens(input.key, form);
  } catch (error) {
    if (
      !(error instanceof MobileUtsError) ||
      error.code !== 'attestation_required' ||
      attestation !== 'assertion'
    ) {
      throw error;
    }
    await addUtsAttestation(form, input.code, true);
    if (input.signal.aborted) {
      return null;
    }
    response = await requestUtsTokens(input.key, form);
  }
  const refreshToken = refreshGrantSchema.parse(response.refresh_token);
  try {
    const { subject, tokens } = readScopedTokens(response, exchanged);
    return { key: input.key, refreshToken, subject, tokens };
  } catch (error) {
    await revokeMobileGrant(refreshToken).catch(() => undefined);
    throw error;
  }
}

/** The token endpoint path, exported so tests and diagnostics name the same constant. */
export const NATIVE_TOKEN_PATH = UTS_TOKEN_PATH;

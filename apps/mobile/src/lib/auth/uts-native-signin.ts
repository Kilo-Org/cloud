import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_MAX_TOKENS_PER_CALL,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  type UtsNativeChallengeResponse,
  UtsNativeChallengeResponseSchema,
  UtsNativeEmailStartResponseSchema,
  UtsNativeSignInErrorBodySchema,
  type UtsNativeTokenRequest,
  UtsNativeTokenResponseSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';

import { buildEmailStartAttestation } from './uts-attestation';
import { exchangeMobileCode } from './uts-code-exchange';
import { MOBILE_UTS_REDIRECT, mobileUtsConfig, PROFILE_SCOPE } from './uts-config';
import { createWidgetSigner } from './uts-login';
import { deleteUtsWidgetKey } from './uts-widget-key';
import { createDpopKey, dpopThumbprint, randomOAuthValue, sha256Base64url } from './uts-dpop';
import { MobileUtsError } from './uts-error';
import { type MobileUtsSession } from './uts-session';

/** The proof a completed platform ceremony hands back, keyed by its sign-in method. */
export type NativeSignInProof =
  | { method: 'apple' | 'google'; idToken: string }
  | { method: 'email_otp'; email: string; code: string }
  | { method: 'passkey'; response: Record<string, unknown> };

const nullableString = z.string().nullish();

/**
 * The platform's `AuthenticationResponseJSON`, normalized to the WebAuthn shape the issuer
 * verifies. iOS `react-native-passkeys` reports absent fields as `null` (`rawId`,
 * `authenticatorAttachment`, `clientExtensionResults`, `attestationObject`, `userHandle`), so the
 * boundary fills or drops them instead of forwarding the untyped platform shape.
 */
export const passkeyResponseSchema = z
  .object({
    id: z.string().min(1),
    rawId: nullableString,
    type: z.string(),
    authenticatorAttachment: nullableString,
    clientExtensionResults: z.record(z.string(), z.unknown()).nullish(),
    response: z.object({
      clientDataJSON: z.string(),
      authenticatorData: z.string(),
      signature: z.string(),
      userHandle: nullableString,
    }),
  })
  .transform(({ id, rawId, type, authenticatorAttachment, clientExtensionResults, response }) => ({
    id,
    rawId: rawId ?? id,
    type,
    ...(authenticatorAttachment ? { authenticatorAttachment } : {}),
    clientExtensionResults: clientExtensionResults ?? {},
    response: {
      clientDataJSON: response.clientDataJSON,
      authenticatorData: response.authenticatorData,
      signature: response.signature,
      ...(response.userHandle ? { userHandle: response.userHandle } : {}),
    },
  }));

const endpointDeadlineMs = 15_000;

async function postJson<T>(path: string, body: unknown, parse: (value: unknown) => T): Promise<T> {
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

/**
 * `POST /signin/native/email/start`: send the six-digit sign-in code to an address. The start
 * consumes a single-use `email` challenge and, where the issuer verifies devices, carries the
 * device proof over it; an unknown App Attest key answers `attestation_required`, so one fresh
 * challenge and a new key are the retry. `withCode` false means codes are stopped for the address
 * and only the emailed link carries the sign-in, so the caller must not open the code form.
 */
export async function startNativeEmailSignIn(email: string): Promise<{ withCode: boolean }> {
  const state = { asserted: false };
  const start = async (replaceAppleKey: boolean) => {
    const challenge = await requestNativeChallenge('email');
    if (challenge.method !== 'email') {
      throw new MobileUtsError('invalid_request');
    }
    const attestation = await buildEmailStartAttestation(challenge.challenge, replaceAppleKey);
    state.asserted = attestation?.kind === 'assertion';
    const started = await postJson(
      UTS_NATIVE_EMAIL_START_PATH,
      {
        client_id: KILO_MOBILE_CLIENT_ID,
        email,
        challenge_id: challenge.challenge_id,
        challenge: challenge.challenge,
        ...(attestation === null ? {} : { attestation: attestation.attestation }),
      },
      value => {
        const parsed = UtsNativeEmailStartResponseSchema.safeParse(value);
        if (!parsed.success) {
          throw new MobileUtsError('invalid_response');
        }
        return parsed.data;
      }
    );
    return started;
  };
  try {
    const first = await start(false);
    return { withCode: first.with_code };
  } catch (error) {
    if (
      !(error instanceof MobileUtsError) ||
      error.code !== 'attestation_required' ||
      !state.asserted
    ) {
      throw error;
    }
    // The issuer consumed the first challenge before it refused the stored key, exactly as the
    // code exchange's retry: a fresh challenge and a newly attested key, once.
    const retried = await start(true);
    return { withCode: retried.with_code };
  }
}

/**
 * `POST /signin/native/challenge`: the nonce Apple or Google embeds in its ID token, the WebAuthn
 * options the passkey authenticator answers, or the single-use challenge the email start proves
 * the device over.
 */
export function requestNativeChallenge(
  method: 'apple' | 'google' | 'passkey' | 'email'
): Promise<UtsNativeChallengeResponse> {
  return postJson(
    UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
    { client_id: KILO_MOBILE_CLIENT_ID, method },
    value => {
      const parsed = UtsNativeChallengeResponseSchema.safeParse(value);
      if (!parsed.success) {
        throw new MobileUtsError('invalid_response');
      }
      return parsed.data;
    }
  );
}

type NativeAuthorizationBody = {
  method: NativeSignInProof['method'];
  client_id: typeof KILO_MOBILE_CLIENT_ID;
  redirect_uri: string;
  scope: string[];
  resource: string[];
};

function authorizationBody(
  method: NativeSignInProof['method'],
  scopes: readonly string[]
): NativeAuthorizationBody {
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

/** Best-effort delete of a signing key whose sign-in never became a session. */
async function discardWidgetSigner(signer: { key: string } | null): Promise<void> {
  if (signer === null) {
    return;
  }
  try {
    await deleteUtsWidgetKey(signer.key);
  } catch {
    // The key is unreachable or already gone; the next sign-in creates a fresh one.
  }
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
  const { environment, scopes } = mobileUtsConfig();
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- the caller aborts while the prior step awaits
  if (signal.aborted) {
    return null;
  }
  // Match the browser sign-in: a platform that can hold the widget's device-bound key signs in
  // with it and asks for the widget scope, so the home widget can renew without the app open.
  const signer = await createWidgetSigner(environment);
  const requestedScopes = signer ? [...new Set([...scopes, KILO_API_HOME_WIDGET_SCOPE])] : scopes;
  const [key, verifier, state] = await Promise.all([
    signer?.key ?? createDpopKey(),
    randomOAuthValue(),
    randomOAuthValue(),
  ]);
  const [codeChallenge, jkt] = await Promise.all([
    sha256Base64url(verifier),
    signer?.thumbprint ?? dpopThumbprint(key),
  ]);
  const common = {
    ...authorizationBody(proof.method, requestedScopes),
    code_challenge: codeChallenge,
    dpop_jkt: jkt,
    state,
  };
  let session: MobileUtsSession | null = null;
  try {
    // Proof validation and the issuer's refusal are answered inside the guarded region too: a
    // request that never becomes a session must not leave the signing key it never bound on the
    // device.
    const request = nativeTokenRequest(proof, challenge, common);
    const { code } = await postJson(UTS_NATIVE_SIGNIN_TOKEN_PATH, request, value => {
      const parsed = UtsNativeTokenResponseSchema.safeParse(value);
      if (!parsed.success) {
        throw new MobileUtsError('invalid_response');
      }
      return parsed.data;
    });
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- the caller aborts during the awaited token request
    if (signal.aborted) {
      return null;
    }
    session = await exchangeMobileCode({
      key,
      verifier,
      code,
      // One token response carries at most `UTS_MAX_TOKENS_PER_CALL` tokens. The code is
      // exchanged for the profile token the restore reads plus as many others as fit; the grant
      // holds every consented scope and the rest are minted lazily by refresh.
      initialScopes: [
        PROFILE_SCOPE,
        ...requestedScopes
          .filter(scope => scope !== PROFILE_SCOPE)
          .slice(0, UTS_MAX_TOKENS_PER_CALL - 1),
      ],
      isSignInActive: () => !signal.aborted,
    });
    return session;
  } finally {
    // A sign-in the caller never persists, or the issuer refused, must not leave its signing key.
    if (session === null) {
      await discardWidgetSigner(signer);
    }
  }
}

/**
 * The `POST /signin/native/token` body one settled platform proof sends. The issuer's schema
 * discriminates on the method, so each proof shape carries only its own credentials.
 */
function nativeTokenRequest(
  proof: NativeSignInProof,
  challenge: UtsNativeChallengeResponse | undefined,
  common: ReturnType<typeof authorizationBody> & {
    code_challenge: string;
    dpop_jkt: string;
    state: string;
  }
): UtsNativeTokenRequest {
  if (proof.method === 'passkey') {
    const parsed = passkeyResponseSchema.safeParse(proof.response);
    if (!parsed.success) {
      throw new MobileUtsError('invalid_response');
    }
    return {
      ...common,
      method: 'passkey',
      response: parsed.data,
    };
  }
  if (proof.method === 'email_otp') {
    return {
      ...common,
      method: 'email_otp',
      email: proof.email,
      code: proof.code,
    };
  }
  if (challenge === undefined || challenge.method !== proof.method) {
    missingChallenge();
  }
  return {
    ...common,
    method: proof.method,
    challenge_id: challenge.challenge_id,
    challenge: challenge.challenge,
    id_token: proof.idToken,
  };
}

function missingChallenge(): never {
  throw new MobileUtsError('invalid_request');
}

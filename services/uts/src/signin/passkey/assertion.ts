import type * as WebAuthnHelpers from '@simplewebauthn/server/helpers';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { base64url, sha256 } from '../../token/credentials';
import type { SignInDeps } from '../deps';
import { type ReplacedSession, sessionCookieValue } from '../session';
import type { BrowserSession, SignInStore, StoredPasskey } from '../store';
import { stepUpRefusesPasskey } from './hardware';
import type { StaffStepUpPurpose } from './step-up-purpose';

/**
 * The passkey sign-in ceremony's verification, shared by the sign-in page's JSON call and the
 * mobile app's native endpoint: the assertion is checked against the stored passkey (or the Web's
 * copy through the lazy import), the counter moves once, and a browser session starts. Neither
 * caller re-implements WebAuthn verification; only where the session token comes from differs.
 */

// `@simplewebauthn/server` and its ASN.1 parsers load on an isolate's first ceremony, not at its
// start, so the token, refresh and ticket paths of the same Worker never pay for them. A static
// import cannot express that: the package is heavy and every route imports this module.
let helpers: Promise<typeof WebAuthnHelpers> | null = null;
const webauthnHelpers = () => (helpers ??= import('@simplewebauthn/server/helpers'));

/** The browser's and the app's timeout for a passkey ceremony; its challenge lives 5 minutes. */
export const PASSKEY_CEREMONY_TIMEOUT_MS = UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS * 1000;

const Base64Url = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(8192);

/** A field a native bridge (iOS `react-native-passkeys`) reports as null when absent. */
export function optionalNativeField<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform(value => value ?? undefined);
}

export const AuthenticatorAttachmentSchema = optionalNativeField(
  z.enum(['cross-platform', 'platform'])
);

/** Extension outputs stay opaque; a native bridge's null means none. */
export const ClientExtensionResultsSchema = z
  .looseObject({})
  .nullish()
  .transform(value => value ?? {});

/**
 * The authenticator's assertion, as the platform's WebAuthn API or a native bridge returns it.
 * `react-native-passkeys` (`PasskeyResponses.swift`) may send `rawId: null`, which reads as the
 * `id`, and an `attestationObject: null` in the response, which is dropped; an empty user handle
 * means none. Any other unknown member fails the parse.
 */
export const AuthenticationResponseSchema = z
  .strictObject({
    id: Base64Url,
    rawId: Base64Url.nullish(),
    type: z.literal('public-key'),
    authenticatorAttachment: AuthenticatorAttachmentSchema,
    clientExtensionResults: ClientExtensionResultsSchema,
    response: z.strictObject({
      clientDataJSON: Base64Url,
      authenticatorData: Base64Url,
      signature: Base64Url,
      userHandle: Base64Url.or(z.literal(''))
        .nullish()
        .transform(value => (value === '' || value === null ? undefined : value)),
      attestationObject: z.null().optional(),
    }),
  })
  .transform(credential => ({
    id: credential.id,
    rawId: credential.rawId ?? credential.id,
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment,
    clientExtensionResults: credential.clientExtensionResults,
    response: {
      clientDataJSON: credential.response.clientDataJSON,
      authenticatorData: credential.response.authenticatorData,
      signature: credential.response.signature,
      userHandle: credential.response.userHandle,
    },
  }));
export type AuthenticationResponse = z.output<typeof AuthenticationResponseSchema>;

/** A response's challenge and the SHA-256 the identity store keeps of it. */
export type ResponseChallenge = { challenge: string; hash: Uint8Array };

function hashChallenge(challenge: string, domain: StaffStepUpPurpose | undefined) {
  return sha256(domain === undefined ? challenge : `${domain}:${challenge}`);
}

export async function newChallenge(domain?: StaffStepUpPurpose) {
  const value = crypto.getRandomValues(new Uint8Array(32));
  return { value, hash: await hashChallenge(base64url(value), domain) };
}

export async function sessionHashOf(request: Request): Promise<Uint8Array | null> {
  const value = sessionCookieValue(request);
  return value === null ? null : await sha256(value);
}

/** The SHA-256 of a response's challenge, or null when the client data holds no valid one. */
export async function challengeHashOf(
  clientDataJSON: string,
  domain?: StaffStepUpPurpose
): Promise<ResponseChallenge | null> {
  let challenge: unknown;
  try {
    challenge = (await webauthnHelpers()).decodeClientDataJSON(clientDataJSON).challenge;
  } catch {
    return null;
  }
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return null;
  return { challenge, hash: await hashChallenge(challenge, domain) };
}

/**
 * Verifies an assertion against the stored passkey. A discoverable sign-in must name the user
 * handle the passkey was created under (WebAuthn section 7.2, step 6).
 */
export async function verifyAssertion(
  response: AuthenticationResponse,
  challenge: string,
  passkey: Pick<StoredPasskey, 'publicKey' | 'signCount' | 'userHandle' | 'transports'>,
  deps: SignInDeps,
  ceremony: 'sign_in' | 'step_up',
  expectedOrigins: readonly string[] = deps.config.relyingParty.origins
): Promise<{ newCount: bigint; backupEligible: boolean; backedUp: boolean } | null> {
  if (ceremony === 'sign_in') {
    const handle = response.response.userHandle;
    if (handle === undefined || handle !== base64url(passkey.userHandle)) return null;
  }
  const json: AuthenticationResponseJSON = { ...response, clientExtensionResults: {} };
  try {
    // Lazy for the same reason as the client-data helper above.
    const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
    const verified = await verifyAuthenticationResponse({
      response: json,
      expectedChallenge: challenge,
      expectedOrigin: [...expectedOrigins],
      expectedRPID: deps.config.relyingParty.rpId,
      credential: {
        // The passkey was found by this id.
        id: response.rawId,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: Number(passkey.signCount),
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
    if (!verified.verified) return null;
    return {
      newCount: BigInt(verified.authenticationInfo.newCounter),
      // The assertion's own BE and BS flags (WebAuthn section 6.1), as this ceremony signed them.
      backupEligible: verified.authenticationInfo.credentialDeviceType === 'multiDevice',
      backedUp: verified.authenticationInfo.credentialBackedUp,
    };
  } catch {
    return null;
  }
}

/** Verifies a step-up assertion with the shared hardware-passkey refusals and failure auditing. */
export async function verifyStepUpAssertion(
  response: AuthenticationResponse,
  challenge: string,
  passkey: StoredPasskey,
  deps: SignInDeps,
  store: SignInStore
): Promise<
  | { outcome: 'verified'; newCount: bigint; backedUp: boolean }
  | { outcome: 'hardware_passkey_required' | 'passkey_refused' }
> {
  const refuse = async (
    outcome: 'hardware_passkey_required' | 'passkey_refused',
    reason: string
  ) => {
    await store.recordPasskeyFailure(deps.config.environment, passkey.passkeyId, 'step_up', reason);
    return { outcome };
  };
  if (stepUpRefusesPasskey(deps.config, passkey))
    return refuse('hardware_passkey_required', 'hardware passkey required');
  const result = await verifyAssertion(response, challenge, passkey, deps, 'step_up');
  if (result === null) return refuse('passkey_refused', 'assertion invalid');
  if (stepUpRefusesPasskey(deps.config, result))
    return refuse('hardware_passkey_required', 'hardware passkey required');
  return { outcome: 'verified', newCount: result.newCount, backedUp: result.backedUp };
}

/** Why a passkey sign-in stopped; each is a refusal the caller answers, never a stored state. */
export type PasskeySignInFailure =
  | 'temporarily_unavailable'
  | 'unknown_challenge'
  | 'unknown_passkey'
  | 'passkey_refused'
  | 'challenge_used'
  | 'account_inactive'
  | 'sso_required';

export type PasskeySignInResult =
  | { outcome: 'signed_in'; session: BrowserSession }
  // The verified account's address, so the page can name it and pre-fill it.
  | { outcome: 'sso_required'; email: string }
  | { outcome: Exclude<PasskeySignInFailure, 'sso_required'> };

/**
 * Signs in with a discoverable passkey assertion: the stored passkey (or the Web's copy, through
 * the lazy import), the assertion check, then the one completing statement. `sessionTokenHash` is
 * the new session's credential; the caller returns it to its own client (a cookie, or a native
 * sign-in that keeps it server-side to read the session); `replacedSessionTokenHash` names the
 * session whose cookie it overwrites.
 *
 * Each database lease is bounded to its own statement, and the request's held connection is
 * released before outbound resolver calls so a slow Web response never pins a pooled connection or
 * spends its operation deadline.
 */
export async function signInWithPasskeyAssertion(
  response: AuthenticationResponse,
  challenge: ResponseChallenge,
  deps: SignInDeps,
  network: Parameters<SignInStore['completeSignIn']>[0]['network'],
  sessionTokenHash: Uint8Array,
  options: ReplacedSession & { native?: boolean } = {}
): Promise<PasskeySignInResult> {
  // iOS reports the platform origin of its passkey assertion as `https://<rpId>`, the app's
  // associated domain; a browser page never does, so only the native flow admits it.
  const expectedOrigins =
    options.native === true
      ? [
          ...new Set([
            ...deps.config.relyingParty.origins,
            ...(deps.config.relyingParty.androidOrigins ?? []),
            `https://${deps.config.relyingParty.rpId}`,
          ]),
        ]
      : deps.config.relyingParty.origins;
  const assertion = {
    ceremony: 'sign_in' as const,
    challengeHash: challenge.hash,
    credentialId: Buffer.from(response.rawId, 'base64url'),
    sessionTokenHash: null,
  };
  const { replacedSessionTokenHash } = options;
  const session = {
    sessionTokenHash,
    ...(replacedSessionTokenHash === undefined ? {} : { replacedSessionTokenHash }),
  };
  const run = async (): Promise<PasskeySignInResult> => {
    const local = await deps.signIn(store => store.readAssertion(assertion));
    const resolve = local.outcome === 'unknown_passkey' ? deps.methods.resolve : undefined;
    const exact = {
      provider: 'passkey' as const,
      subject: response.rawId,
      rpId: deps.config.relyingParty.rpId,
    };
    let proof: Pick<
      StoredPasskey,
      'accountId' | 'publicKey' | 'signCount' | 'userHandle' | 'transports'
    >;
    if (local.outcome === 'ok') {
      proof = local;
    } else {
      if (resolve === undefined || local.outcome !== 'unknown_passkey') {
        return {
          outcome: local.outcome === 'unknown_passkey' ? 'unknown_passkey' : 'unknown_challenge',
        };
      }
      // No database connection or operation deadline may stay held across Web's resolver.
      deps.releaseStore?.();
      const source = await resolve({ ...exact, phase: 'verify' });
      if (source.outcome === 'retry') return { outcome: 'temporarily_unavailable' };
      // Only a credential neither store holds is unknown: the sign-in page then tells the browser's
      // passkey provider to drop it (WebAuthn Level 3 `signalUnknownCredential`). Web's other
      // answers (a blocked account, a pending step) name a passkey that exists.
      if (source.outcome !== 'credential') {
        return { outcome: source.outcome === 'missing' ? 'unknown_passkey' : 'passkey_refused' };
      }
      proof = {
        accountId: source.accountId,
        publicKey: Buffer.from(source.publicKey, 'base64url'),
        signCount: BigInt(source.signCount),
        userHandle: Buffer.from(source.userHandle, 'base64url'),
        transports: [],
      };
    }
    const result = await verifyAssertion(
      response,
      challenge.challenge,
      proof,
      deps,
      'sign_in',
      expectedOrigins
    );
    if (result === null) {
      if (local.outcome === 'ok') {
        await deps.signIn(store =>
          store.recordPasskeyFailure(
            deps.config.environment,
            local.passkeyId,
            'sign_in',
            'assertion invalid'
          )
        );
      }
      return { outcome: 'passkey_refused' };
    }
    if (resolve !== undefined) {
      // A verify phase that touched the store must not keep its connection for the settle call.
      deps.releaseStore?.();
      const settled = await resolve({ ...exact, phase: 'settle' });
      if (settled.outcome === 'retry') return { outcome: 'temporarily_unavailable' };
      if (settled.outcome !== 'ready' || settled.accountId !== proof.accountId)
        return { outcome: 'passkey_refused' };
      return await deps.signIn(async (store): Promise<PasskeySignInResult> => {
        const reread = await store.readAssertion(assertion);
        if (
          reread.outcome !== 'ok' ||
          reread.accountId !== proof.accountId ||
          !Buffer.from(reread.publicKey).equals(proof.publicKey) ||
          !Buffer.from(reread.userHandle).equals(proof.userHandle) ||
          (result.newCount <= reread.signCount &&
            (result.newCount !== 0n || reread.signCount !== 0n))
        ) {
          return { outcome: 'passkey_refused' };
        }
        return await completePasskeySignIn(
          store,
          reread,
          result,
          deps,
          challenge,
          session,
          network
        );
      });
    }
    if (local.outcome !== 'ok') {
      return {
        outcome: local.outcome === 'unknown_passkey' ? 'unknown_passkey' : 'unknown_challenge',
      };
    }
    return await deps.signIn(store =>
      completePasskeySignIn(store, local, result, deps, challenge, session, network)
    );
  };
  return deps.withStoreScope === undefined ? run() : deps.withStoreScope(run);
}

async function completePasskeySignIn(
  store: SignInStore,
  local: StoredPasskey,
  result: { newCount: bigint; backedUp: boolean },
  deps: SignInDeps,
  challenge: ResponseChallenge,
  session: ReplacedSession & { sessionTokenHash: Uint8Array },
  network: Parameters<SignInStore['completeSignIn']>[0]['network']
): Promise<PasskeySignInResult> {
  const signedIn = await store.completeSignIn({
    challengeHash: challenge.hash,
    passkeyId: local.passkeyId,
    previousCount: local.signCount,
    newCount: result.newCount,
    backedUp: result.backedUp,
    environment: deps.config.environment,
    ...session,
    network,
  });
  if (signedIn.outcome === 'sso_required') {
    return { outcome: 'sso_required', email: signedIn.email };
  }
  if (signedIn.outcome !== 'signed_in') {
    return {
      outcome: signedIn.outcome === 'counter_conflict' ? 'challenge_used' : signedIn.outcome,
    };
  }
  return { outcome: 'signed_in', session: signedIn.session };
}

export type PasskeySignInOptions =
  | { outcome: 'options'; options: PublicKeyCredentialRequestOptionsJSON }
  | {
      outcome:
        | 'no_passkey'
        | 'limit_reached'
        | 'account_managed_by_web'
        | 'no_session'
        | 'gate_required'
        | 'session_mismatch'
        | 'hardware_passkey_required';
    };

/**
 * The sign-in page's passkey options, for a caller that has no browser page: the server-side
 * challenge is stored by the same statement the page uses, so the assertion verifies identically.
 */
export async function passkeySignInOptions(
  deps: SignInDeps,
  store: SignInStore
): Promise<PasskeySignInOptions> {
  const challenge = await newChallenge();
  const created = await store.createChallenge({
    ceremony: 'sign_in',
    challengeHash: challenge.hash,
    rpId: deps.config.relyingParty.rpId,
    sessionTokenHash: null,
    newUserHandle: null,
  });
  if (created.outcome !== 'created') return { outcome: created.outcome };
  // Lazy for the same reason as the client-data helper above.
  const { generateAuthenticationOptions } = await import('@simplewebauthn/server');
  return {
    outcome: 'options',
    options: await generateAuthenticationOptions({
      rpID: deps.config.relyingParty.rpId,
      challenge: challenge.value,
      timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: [],
    }),
  };
}

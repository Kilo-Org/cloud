import type * as WebAuthn from '@simplewebauthn/server';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  UTS_PASSKEY_STEP_UP_CONTEXT_HEADER,
  aaguidOrNull,
  describePasskeyAuthenticator,
  isDefaultPasskeyName,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { failureResponse } from '../../oauth/errors';
import { jsonResponse } from '../../responses';
import { base64url, randomCredential, sha256 } from '../../token/credentials';
import { ssoDomain } from '../identity-settlement';
import { lastMethodCookie } from '../last-method';
import { anonymousWriteRefusal } from '../limits';
import { requestNetwork } from '../network';
import { readSameOriginJson } from '../requests';
import { sessionCookie } from '../session';
import type { SignInDeps } from '../deps';
import type { SignInMethods } from '../flows';
import type { PasskeyDescriptor, SignInStore } from '../store';
import { isStaffStepUpPurpose, type StepUpPurpose } from '../step-up-purpose';
import {
  AuthenticationResponseSchema,
  AuthenticatorAttachmentSchema,
  ClientExtensionResultsSchema,
  PASSKEY_CEREMONY_TIMEOUT_MS,
  type ResponseChallenge,
  challengeHashOf,
  newChallenge,
  optionalNativeField,
  sessionHashOf,
  signInWithPasskeyAssertion,
  verifyAssertion,
} from './assertion';
import { stepUpPasskeyFilter, stepUpRefusesPasskey } from './hardware';

/**
 * `@simplewebauthn/server` and its ASN.1 parsers load on an isolate's first ceremony, not at its
 * start, so the token, refresh and ticket paths of the same Worker never pay for them.
 */
let library: Promise<typeof WebAuthn> | null = null;
const webauthn = () => (library ??= import('@simplewebauthn/server'));

/**
 * The WebAuthn ceremonies of the sign-in pages (design 5.14), through `@simplewebauthn/server`:
 * sign-in with a discoverable passkey, which starts a browser session; registration of a passkey
 * in a signed-in session, a tier A action; and a passkey step-up of a session, a tier B check.
 *
 * * `POST /signin/passkey/options` stores a challenge (one statement) and answers the options.
 * * `POST /signin/passkey/verify` reads the challenge and the passkey (one statement), verifies
 *   the response in the Worker, and records the result (one statement): the session, the
 *   registration or the step-up, which consumes the challenge. Both statements share one
 *   connection.
 *
 * Every ceremony requires user verification, as the web app's passkeys do today. The relying
 * party comes from configuration (`WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS`), never from the request.
 */

const RP_NAME = 'Kilo';
/**
 * The step-up context: `device` marks the device approval's step-up, whose refusal may offer the
 * SSO recovery; `staff` marks the staff step-up page (src/signin/passkey-step-up.ts), the one
 * ceremony whose proof the step-up-gated staff scopes accept. A header, never a body field, so a
 * page served by the new script still passes the previous Worker's strict request schema during
 * a gradual rollout or a rollback; `Headers.get` matches the name case-insensitively.
 */
const STEP_UP_CONTEXT = UTS_PASSKEY_STEP_UP_CONTEXT_HEADER;

function stepUpPurposeOf(request: Request): StepUpPurpose {
  const context = request.headers.get(STEP_UP_CONTEXT);
  return isStaffStepUpPurpose(context) ? context : 'generic';
}

/** A passkey request body holds one authenticator response; a larger body is refused unread. */
const MAX_BODY_BYTES = 16 * 1024;

const Base64Url = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(8192);
const TRANSPORTS = ['ble', 'hybrid', 'internal', 'nfc', 'usb', 'smart-card', 'cable'] as const;

/** The authenticator's attestation, as the platform's WebAuthn API or a native bridge returns it. */
export const RegistrationResponseSchema = z.strictObject({
  id: Base64Url,
  rawId: Base64Url,
  type: z.literal('public-key'),
  authenticatorAttachment: AuthenticatorAttachmentSchema,
  clientExtensionResults: ClientExtensionResultsSchema,
  response: z.strictObject({
    clientDataJSON: Base64Url,
    attestationObject: Base64Url,
    authenticatorData: optionalNativeField(Base64Url),
    transports: optionalNativeField(z.array(z.enum(TRANSPORTS)).max(8)),
    publicKeyAlgorithm: optionalNativeField(z.number().int()),
    publicKey: optionalNativeField(Base64Url),
  }),
});

/** A passkey's name as the user's list shows it. */
const PasskeyNameSchema = z
  .string()
  .trim()
  .regex(/^[^\p{Cc}\p{Cf}]{1,100}$/u);

/**
 * The options request: `autofill` marks the passkey page's conditional request, which asks for a
 * challenge on every sign-in page view and so counts in a smaller window than the passkey button
 * (src/signin/limits.ts). Only the sign-in ceremony has one.
 */
const OptionsRequestSchema = z.discriminatedUnion('ceremony', [
  z.strictObject({ ceremony: z.literal('sign_in'), autofill: z.boolean().optional() }),
  z.strictObject({ ceremony: z.literal('registration') }),
  z.strictObject({
    ceremony: z.literal('step_up'),
    expectedSessionId: z.uuid().optional(),
  }),
]);

const VerifyRequestSchema = z.discriminatedUnion('ceremony', [
  z.strictObject({ ceremony: z.literal('sign_in'), response: AuthenticationResponseSchema }),
  z.strictObject({
    ceremony: z.literal('step_up'),
    response: AuthenticationResponseSchema,
    expectedSessionId: z.uuid().optional(),
  }),
  z.strictObject({
    ceremony: z.literal('registration'),
    response: RegistrationResponseSchema,
    name: PasskeyNameSchema,
  }),
]);

/** The reason strings of a refused ceremony; the response and the audit row carry only these. */
type Refusal =
  | 'no_session'
  | 'unknown_challenge'
  | 'unknown_passkey'
  | 'passkey_refused'
  | 'challenge_used'
  | 'gate_required'
  | 'already_registered'
  | 'limit_reached'
  | 'account_inactive'
  | 'account_managed_by_web'
  | 'sso_required'
  | 'session_mismatch'
  | 'hardware_passkey_required';

const REFUSAL_STATUS: Record<Refusal, number> = {
  no_session: 401,
  unknown_challenge: 400,
  unknown_passkey: 400,
  passkey_refused: 400,
  challenge_used: 400,
  gate_required: 403,
  already_registered: 409,
  limit_reached: 409,
  account_inactive: 403,
  account_managed_by_web: 409,
  // The account's address is in a domain whose org requires SSO (design 5.2).
  sso_required: 403,
  // Another tab replaced the issuer cookie after this page rendered for one session.
  session_mismatch: 403,
  // The step-up admits only a device-bound passkey (src/signin/passkey/hardware.ts); retrying
  // with the same passkeys cannot pass.
  hardware_passkey_required: 403,
};

function refused(reason: Refusal): Response {
  return jsonResponse({ error: reason }, REFUSAL_STATUS[reason]);
}

function descriptorsJson(passkeys: readonly PasskeyDescriptor[]) {
  return passkeys.map(passkey => ({
    id: base64url(passkey.credentialId),
    transports: [...passkey.transports],
  }));
}

/**
 * What the options ceremony reads. The sign-in methods are read only for the device step-up's
 * `no_passkey` recovery, so a caller can hand over a loader and skip building them otherwise.
 */
type PasskeyOptionsDeps = Pick<SignInDeps, 'config' | 'signIn'> & {
  methods: SignInMethods | (() => Promise<SignInMethods>);
};

export async function handlePasskeyOptions(
  request: Request,
  deps: PasskeyOptionsDeps
): Promise<Response> {
  const body = await readSameOriginJson(request, OptionsRequestSchema, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const { rpId } = deps.config.relyingParty;
  const { ceremony } = body;
  const sessionTokenHash = ceremony === 'sign_in' ? null : await sessionHashOf(request);
  if (ceremony !== 'sign_in' && sessionTokenHash === null) return refused('no_session');
  // Every challenge is a row: a sign-in counts per network in its own windows, and a session
  // ceremony (registration, step-up) counts in one of its own before its session read.
  const address = requestNetwork(request).clientIp;
  const autofill = 'autofill' in body && body.autofill === true;
  const limited = anonymousWriteRefusal(
    address,
    ceremony !== 'sign_in'
      ? 'passkey_session_challenge'
      : autofill
        ? 'passkey_autofill_challenge'
        : 'passkey_sign_in_challenge'
  );
  if (limited !== null) return limited;
  const purpose: StepUpPurpose = ceremony === 'step_up' ? stepUpPurposeOf(request) : 'generic';
  const challenge = await newChallenge(purpose === 'generic' ? undefined : purpose);

  try {
    const created = await deps.signIn(async store =>
      store.createChallenge({
        ceremony,
        challengeHash: challenge.hash,
        rpId,
        sessionTokenHash,
        newUserHandle:
          ceremony === 'registration' ? crypto.getRandomValues(new Uint8Array(32)) : null,
        ...(body.ceremony === 'step_up' && body.expectedSessionId !== undefined
          ? { expectedSessionId: body.expectedSessionId }
          : {}),
        ...(ceremony === 'step_up' ? stepUpPasskeyFilter(deps.config) : {}),
      })
    );
    // A step-up for an account without a passkey names what the device page can offer: only a
    // live read tells whether its address's domain can still start SSO, and that read runs only
    // here, for the device page's own step-up, when a user actually reaches the recovery. The
    // consent and passkey step-up pages ignore `sso`, so they never pay for it. Every other
    // refusal stays reason-only, and the address itself never leaves the Worker.
    if (created.outcome === 'no_passkey') {
      let ssoStartable = false;
      const email = created.email;
      if (
        request.headers.get(STEP_UP_CONTEXT) === 'device' &&
        !created.recent &&
        created.sso &&
        email !== null
      ) {
        try {
          const methods = typeof deps.methods === 'function' ? await deps.methods() : deps.methods;
          if (methods.settings.sso.status === 'on' && methods.ssoStartAvailable !== undefined) {
            ssoStartable = await methods.ssoStartAvailable(ssoDomain(email));
          }
        } catch {
          ssoStartable = false;
        }
      }
      return jsonResponse({ error: 'no_passkey', recent: created.recent, sso: ssoStartable }, 409);
    }
    if (created.outcome !== 'created') return refused(created.outcome);
    if (ceremony === 'registration') {
      if (created.registration === null) throw new Error('a registration challenge without a user');
      const { generateRegistrationOptions } = await webauthn();
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: rpId,
        userName: created.registration.accountEmail,
        userID: new Uint8Array(created.registration.userHandle),
        challenge: challenge.value,
        timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
        attestationType: 'none',
        excludeCredentials: descriptorsJson(created.passkeys),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      return jsonResponse({ options }, 200);
    }
    const { generateAuthenticationOptions } = await webauthn();
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      challenge: challenge.value,
      timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: ceremony === 'step_up' ? descriptorsJson(created.passkeys) : [],
    });
    return jsonResponse({ options }, 200);
  } catch (error) {
    return failureResponse(error, 'passkey_options');
  }
}

type Verified = z.output<typeof VerifyRequestSchema>;

async function verifySignIn(
  request: Request,
  body: Extract<Verified, { ceremony: 'sign_in' }>,
  challenge: ResponseChallenge,
  deps: SignInDeps,
  store: SignInStore
): Promise<Response> {
  const sessionToken = randomCredential();
  const result = await signInWithPasskeyAssertion(
    body.response,
    challenge,
    deps,
    store,
    requestNetwork(request),
    await sha256(sessionToken)
  );
  if (result.outcome === 'temporarily_unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503);
  }
  // The assertion verified, so the page may name the address its organization requires; every
  // refusal before that point answers with its reason alone.
  if (result.outcome === 'sso_required') {
    return jsonResponse({ error: 'sso_required', email: result.email }, 403);
  }
  // An unknown credential keeps a refused one's status and reason. Its one addition lets the page
  // ask the browser's passkey provider to drop the credential it presented (WebAuthn Level 3
  // `signalUnknownCredential`): a credential id is at least 16 random bytes, so the hint answers
  // only for an id the caller already holds, and never names an account.
  if (result.outcome === 'unknown_passkey') {
    return jsonResponse(
      { error: 'passkey_refused', unknown_credential: true },
      REFUSAL_STATUS.passkey_refused
    );
  }
  if (result.outcome !== 'signed_in') return refused(result.outcome);
  const response = jsonResponse({ outcome: 'signed_in' }, 200, {
    'Set-Cookie': sessionCookie(sessionToken),
  });
  response.headers.append('Set-Cookie', lastMethodCookie('passkey'));
  return response;
}

async function verifyStepUp(
  body: Extract<Verified, { ceremony: 'step_up' }>,
  { sessionTokenHash, challenge }: SessionCeremony,
  purpose: StepUpPurpose,
  deps: SignInDeps,
  store: SignInStore
): Promise<Response> {
  const local = await store.readAssertion({
    ceremony: 'step_up',
    challengeHash: challenge.hash,
    credentialId: Buffer.from(body.response.rawId, 'base64url'),
    sessionTokenHash,
    ...(body.expectedSessionId === undefined ? {} : { expectedSessionId: body.expectedSessionId }),
  });
  if (local.outcome !== 'ok') return refused(local.outcome);
  if (stepUpRefusesPasskey(deps.config, local)) {
    await store.recordPasskeyFailure(
      deps.config.environment,
      local.passkeyId,
      'step_up',
      'hardware passkey required'
    );
    return refused('hardware_passkey_required');
  }
  const result = await verifyAssertion(body.response, challenge.challenge, local, deps, 'step_up');
  if (result === null) {
    await store.recordPasskeyFailure(
      deps.config.environment,
      local.passkeyId,
      'step_up',
      'assertion invalid'
    );
    return refused('passkey_refused');
  }
  if (stepUpRefusesPasskey(deps.config, result)) {
    await store.recordPasskeyFailure(
      deps.config.environment,
      local.passkeyId,
      'step_up',
      'hardware passkey required'
    );
    return refused('hardware_passkey_required');
  }
  const stepUp = await store.completeStepUp({
    challengeHash: challenge.hash,
    passkeyId: local.passkeyId,
    previousCount: local.signCount,
    newCount: result.newCount,
    backedUp: result.backedUp,
    environment: deps.config.environment,
    sessionTokenHash,
    expectedSessionId: body.expectedSessionId,
    purpose,
  });
  if (stepUp.outcome !== 'completed') {
    return refused(stepUp.outcome === 'counter_conflict' ? 'challenge_used' : stepUp.outcome);
  }
  return jsonResponse(
    {
      outcome: 'step_up_completed',
      expires_at: stepUp.expiresAt.toISOString(),
      handle_updated: stepUp.handleUpdated,
    },
    200
  );
}

/** A session ceremony's request: the session cookie's hash and the response's own challenge. */
type SessionCeremony = {
  sessionTokenHash: Uint8Array;
  challenge: ResponseChallenge;
};

async function verifyRegistration(
  body: Extract<Verified, { ceremony: 'registration' }>,
  { sessionTokenHash, challenge }: SessionCeremony,
  deps: SignInDeps,
  store: SignInStore
): Promise<Response> {
  const json: RegistrationResponseJSON = { ...body.response, clientExtensionResults: {} };
  let info;
  try {
    const { verifyRegistrationResponse } = await webauthn();
    const verified = await verifyRegistrationResponse({
      response: json,
      // The registration statement accepts only a challenge this session was given.
      expectedChallenge: challenge.challenge,
      expectedOrigin: [...deps.config.relyingParty.origins],
      expectedRPID: deps.config.relyingParty.rpId,
      requireUserVerification: true,
    });
    if (!verified.verified) return refused('passkey_refused');
    info = verified.registrationInfo;
  } catch {
    return refused('passkey_refused');
  }
  const aaguid = aaguidOrNull(info.aaguid);
  const backupEligible = info.credentialDeviceType === 'multiDevice';
  // The page sends the generic default when its owner names nothing: the passkey then takes its
  // authenticator's name where the AAGUID lists one, and a chosen name is always kept.
  const { providerName } = describePasskeyAuthenticator({
    aaguid,
    backupEligible,
    backedUp: info.credentialBackedUp,
  });
  const registered = await store.registerPasskey({
    environment: deps.config.environment,
    challengeHash: challenge.hash,
    sessionTokenHash,
    credentialId: Buffer.from(info.credential.id, 'base64url'),
    publicKey: info.credential.publicKey,
    signCount: BigInt(info.credential.counter),
    aaguid,
    transports: body.response.response.transports ?? [],
    backupEligible,
    backedUp: info.credentialBackedUp,
    name: isDefaultPasskeyName(body.name) ? (providerName ?? body.name) : body.name,
  });
  if (registered.outcome !== 'registered') return refused(registered.outcome);
  return jsonResponse(
    {
      outcome: 'registered',
      passkey_id: registered.passkeyId,
      // Every passkey the account now holds, which the page signals to the browser's provider.
      accepted: registered.accepted.map(user => ({
        user_id: user.userId,
        credential_ids: user.credentialIds,
      })),
    },
    201
  );
}

export async function handlePasskeyVerify(request: Request, deps: SignInDeps): Promise<Response> {
  const body = await readSameOriginJson(request, VerifyRequestSchema, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  // Every cheap refusal runs before the store opens a connection: an anonymous sign-in counts in
  // its own window (each one can reach Web's resolver), and a session ceremony counts in another,
  // then needs its cookie and a decodable challenge.
  const limited = anonymousWriteRefusal(
    requestNetwork(request).clientIp,
    body.ceremony === 'sign_in' ? 'passkey_sign_in_verify' : 'passkey_session_verify'
  );
  if (limited !== null) return limited;
  if (body.ceremony === 'sign_in') {
    const challenge = await challengeHashOf(body.response.response.clientDataJSON);
    if (challenge === null) return refused('unknown_challenge');
    return await inStore(deps, store => verifySignIn(request, body, challenge, deps, store));
  }
  const sessionTokenHash = await sessionHashOf(request);
  if (sessionTokenHash === null) return refused('no_session');
  const purpose: StepUpPurpose = body.ceremony === 'step_up' ? stepUpPurposeOf(request) : 'generic';
  const challenge = await challengeHashOf(
    body.response.response.clientDataJSON,
    purpose === 'generic' ? undefined : purpose
  );
  if (challenge === null) return refused('unknown_challenge');
  const session = { sessionTokenHash, challenge };
  if (body.ceremony === 'registration') {
    return await inStore(deps, store => verifyRegistration(body, session, deps, store));
  }
  return await inStore(deps, store => verifyStepUp(body, session, purpose, deps, store));
}

async function inStore(
  deps: SignInDeps,
  verify: (store: SignInStore) => Promise<Response>
): Promise<Response> {
  try {
    return await deps.signIn(verify);
  } catch (error) {
    return failureResponse(error, 'passkey_verify');
  }
}

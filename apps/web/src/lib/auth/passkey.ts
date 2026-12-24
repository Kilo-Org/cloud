import 'server-only';

import { createHash, randomBytes, randomUUID } from 'crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  PASSKEY_REGISTRATION_ALGORITHMS,
  describePasskeyAuthenticator,
} from '@kilocode/uts-contracts';
import {
  kilocode_users,
  passkey_challenges,
  passkey_credentials,
  passkey_management_authorizations,
  passkey_sign_in_tickets,
  type PasskeyChallenge,
  type PasskeyCredential,
  type PasskeySignInTicket,
  type User,
} from '@kilocode/db/schema';

import assetLinks from '../../../public/.well-known/assetlinks.json';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { isWebSessionCurrent } from '@kilocode/web-shared/lib/web-session-revocation';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  PASSKEY_STEP_UP_ERROR_CODES,
  type PasskeyErrorCode,
} from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';
import {
  ssoAuthorityForUser,
  ssoClaimsJoinCondition,
  ssoClaimsLateral,
  userEmailDomain,
} from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import {
  advanceUserAuthorityVersion,
  credentialRemovalAuthorityEvent,
  enqueueUserAuthority,
  revokeInternalReadProxyForSubjects,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  runHeldWebAuthorityMutation,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { deleteExpiredPasskeyManagementAuthorizations } from './passkey-management';
import {
  checkPasskeyEnrollmentCode,
  consumePasskeyEnrollmentCode,
  PasskeyEnrollmentCodeRefusedError,
  type PasskeyEnrollmentEmailCode,
} from './passkey-enrollment-email-code';

/**
 * WebAuthn ceremonies for passkey registration and sign-in.
 *
 * The relying party is fixed by configuration, never by the request: `rpId` is
 * the host of `NEXTAUTH_URL` without the port, and the accepted origins are
 * that URL's origin plus the origins of the Kilo mobile app. A request-derived
 * rpId would be `api.kilo.ai` for the mobile app (which reaches these routes
 * through `API_BASE_URL`), and neither that host nor a request-derived origin
 * can satisfy the associated-domain/credential binding the browser or platform
 * authenticator created against `app.kilo.ai`.
 *
 * Resolved per ceremony rather than at module load: `@kilocode/web-shared/lib/user/server` imports
 * this module for the sign-in provider, so importing it must not require a
 * WebAuthn configuration. A process without a relying party still loads the
 * route graph and only fails when a ceremony actually runs.
 */
const ANDROID_PACKAGE_NAME = 'com.kilocode.kiloapp';

/**
 * The certificate the CI dev client is signed with. It is a debug key, so its
 * origin is accepted only outside production: a debug-signed build must never
 * be able to register or use a production credential.
 */
const ANDROID_DEBUG_CERT_FINGERPRINT =
  'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C';

/**
 * Android platform authenticators report their origin as
 * `android:apk-key-hash:<hash>`, where `<hash>` is the unpadded base64url
 * SHA-256 of the calling app's signing certificate. The authenticator binds
 * the credential to that certificate, so a native app's response can only
 * verify when the certificate it was signed with is among the accepted
 * origins. These are derived from the release fingerprints Digital Asset Links
 * publishes in `public/.well-known/assetlinks.json`; the two must not drift.
 */
function fingerprintToAndroidOrigin(fingerprint: string): string {
  const bytes = Buffer.from(fingerprint.replace(/:/g, ''), 'hex');
  return `android:apk-key-hash:${bytes.toString('base64url')}`;
}

function getReleaseAndroidOrigins(): string[] {
  const origins: string[] = [];
  for (const entry of assetLinks) {
    if (entry.target.namespace !== 'android_app') continue;
    if (entry.target.package_name !== ANDROID_PACKAGE_NAME) continue;
    for (const fingerprint of entry.target.sha256_cert_fingerprints) {
      origins.push(fingerprintToAndroidOrigin(fingerprint));
    }
  }
  return origins;
}

/**
 * Resolve the configured relying party. `rpId` is the host of `NEXTAUTH_URL`
 * without the port, and `origin` is that URL's origin. Both relying-party
 * helpers read it through here, so a credential registered by an ordinary
 * ceremony always verifies for a privileged step-up: WebAuthn binds the
 * credential and challenge to this `rpId`.
 */
function nextAuthRelyingParty(): { rpId: string; origin: string } {
  const url = new URL(NEXTAUTH_URL);
  return { rpId: url.hostname, origin: url.origin };
}

function getRelyingParty(): { rpId: string; expectedOrigins: string[] } {
  const { rpId, origin } = nextAuthRelyingParty();
  const expectedOrigins = [origin, ...getReleaseAndroidOrigins()];
  if (process.env.NODE_ENV !== 'production') {
    expectedOrigins.push(fingerprintToAndroidOrigin(ANDROID_DEBUG_CERT_FINGERPRINT));
  }
  return { rpId, expectedOrigins };
}

/**
 * The web-only relying party used by privileged MFA step-up. The native app
 * must never complete a step-up: accepting an `android:apk-key-hash` origin
 * there would let a mobile client borrow a browser session's proof.
 */
export function getWebRelyingParty(): { rpId: string; expectedOrigin: string } {
  const { rpId, origin } = nextAuthRelyingParty();
  return { rpId, expectedOrigin: origin };
}

const rpName = 'Kilo Code';

/** Challenges are single-use and short-lived: the user completes the ceremony now. */
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** Sign-in tickets are single-use and short-lived: they are redeemed immediately. */
const SIGN_IN_TICKET_TTL_MS = 2 * 60 * 1000;

/** A ceremony name; a challenge only ever authorizes its own ceremony. */
type PasskeyCeremony = 'registration' | 'authentication';

export type { PasskeyErrorCode };

/**
 * A refused passkey ceremony. `code` is the stable contract the routes return;
 * message text is never surfaced to the client.
 */
export class PasskeyVerificationError extends Error {
  readonly code: PasskeyErrorCode;

  constructor(code: PasskeyErrorCode) {
    super(code);
    this.name = 'PasskeyVerificationError';
    this.code = code;
  }
}

export type RegistrationOptionsResult = {
  challengeId: string;
  options: PublicKeyCredentialCreationOptionsJSON;
};

export type AuthenticationOptionsResult = {
  challengeId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
};

/**
 * Consume a challenge row atomically. Exactly one caller can win the
 * `UPDATE ... WHERE consumed_at IS NULL AND expires_at > NOW()`: a replayed or
 * concurrent ceremony matches no row. The losing caller is classified with a
 * follow-up read (never a write) so it can be told whether the challenge had
 * already been used or is gone.
 */
async function consumeChallenge(
  challengeId: string,
  ceremony: PasskeyCeremony
): Promise<PasskeyChallenge> {
  const [consumed] = await db
    .update(passkey_challenges)
    .set({ consumed_at: sql`NOW()` })
    .where(
      and(
        eq(passkey_challenges.id, challengeId),
        eq(passkey_challenges.kind, ceremony),
        isNull(passkey_challenges.consumed_at),
        sql`${passkey_challenges.expires_at} > NOW()`
      )
    )
    .returning();

  if (consumed) {
    return consumed;
  }

  const [existing] = await db
    .select({
      kind: passkey_challenges.kind,
      consumed_at: passkey_challenges.consumed_at,
    })
    .from(passkey_challenges)
    .where(eq(passkey_challenges.id, challengeId))
    .limit(1);

  // A row consumed by an earlier ceremony is a replay; everything else (no
  // row, another ceremony's challenge, or an expired challenge) has no live
  // challenge to verify against.
  if (existing && existing.kind === ceremony && existing.consumed_at !== null) {
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.challengeAlreadyUsed);
  }
  throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.challengeExpired);
}

/**
 * Read the challenge the client claims it signed, from the client data. Used
 * only to name a mismatch precisely; verification still runs against the
 * challenge stored on the row.
 */
function readPresentedChallenge(response: {
  response?: { clientDataJSON?: unknown };
}): string | null {
  const clientDataJSON = response.response?.clientDataJSON;
  if (typeof clientDataJSON !== 'string') {
    return null;
  }
  try {
    return decodeClientDataJSON(clientDataJSON).challenge;
  } catch {
    return null;
  }
}

/**
 * Refuse a ceremony whose client data names another challenge. A response can
 * omit the client data challenge or carry one that cannot be parsed, so only a
 * readable mismatch is refused here; verification still runs against the
 * stored challenge.
 */
function assertPresentedChallenge(
  response: { response?: { clientDataJSON?: unknown } },
  storedChallenge: string
): void {
  const presentedChallenge = readPresentedChallenge(response);
  if (presentedChallenge !== null && presentedChallenge !== storedChallenge) {
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.wrongChallenge);
  }
}

/**
 * Normalize a failed WebAuthn call: our own refusal keeps its code, and every
 * library throw becomes `VERIFICATION_FAILED`, so library detail never reaches
 * the client.
 */
function normalizeVerificationFailure(error: unknown): never {
  if (error instanceof PasskeyVerificationError) {
    throw error;
  }
  throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
}

/**
 * Run one WebAuthn verifier and return its verified result. A verifier that
 * reports `verified: false` is refused with the same code as a throw, and every
 * throw is normalized, so library detail never reaches the client.
 */
async function verifyOrRefuse<T extends { verified: boolean }>(
  call: () => Promise<T>
): Promise<T & { verified: true }> {
  function isVerified(result: T): result is T & { verified: true } {
    return result.verified;
  }

  try {
    const result = await call();
    if (!isVerified(result)) {
      throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    }
    return result;
  } catch (error) {
    normalizeVerificationFailure(error);
  }
}

/**
 * Store a freshly minted challenge and return the opaque id the client echoes
 * back. The row carries the ceremony it authorizes and, for registration, the
 * owner it was minted for; authentication is usernameless, so its owner is
 * null.
 */
async function storeChallenge(
  challenge: string,
  ceremony: PasskeyCeremony,
  kiloUserId: string | null
): Promise<string> {
  const challengeId = randomUUID();
  await db.insert(passkey_challenges).values({
    id: challengeId,
    challenge,
    kind: ceremony,
    kilo_user_id: kiloUserId,
    expires_at: new Date(Date.now() + CHALLENGE_TTL_MS).toISOString(),
  });
  return challengeId;
}

/**
 * Create the WebAuthn registration options for a signed-in user and store the
 * challenge server-side.
 *
 * `options.user.id` is the SHA-256 of the Kilo user id, not the id itself:
 * WebAuthn caps `user.id` at 64 bytes and a Kilo user id can be an
 * `oauth/...` string. `residentKey: 'required'` makes the credential
 * discoverable, which is what the usernameless sign-in path needs.
 */
export async function createRegistrationOptions(
  kiloUserId: string,
  email: string
): Promise<RegistrationOptionsResult> {
  const { rpId } = getRelyingParty();

  const existingCredentials = await db
    .select({
      credential_id: passkey_credentials.credential_id,
      transports: passkey_credentials.transports,
    })
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, kiloUserId));

  const options = await generateRegistrationOptions({
    supportedAlgorithmIDs: PASSKEY_REGISTRATION_ALGORITHMS,
    rpName,
    rpID: rpId,
    userName: email,
    userID: new Uint8Array(createHash('sha256').update(kiloUserId).digest()),
    attestationType: 'none',
    excludeCredentials: existingCredentials.map(credential => ({
      id: credential.credential_id,
      transports: credential.transports ?? undefined,
    })),
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred',
    },
  });

  const challengeId = await storeChallenge(options.challenge, 'registration', kiloUserId);

  return { challengeId, options };
}

/**
 * Verify a registration attestation against the challenge stored on the row —
 * never against anything in the request body — and bind the resulting
 * credential to the authenticated user.
 *
 * Refuses a challenge that is missing, consumed or expired, refuses an
 * attestation that does not verify (including one signed for another origin or
 * rpId, both of which the library checks against this configuration), and
 * refuses a credential id that is already bound to a user.
 *
 * `authorize` runs inside the transaction that locks the user row and inserts
 * the credential, before the insert. A refused authorization throws and rolls
 * the whole enrollment back, so a credential and the authority that allowed it
 * commit or fail together.
 */
async function verifyRegistrationWithAuthorization(
  kiloUserId: string,
  challengeId: string,
  response: RegistrationResponseJSON,
  authorize: (
    tx: DrizzleTransaction,
    owner: { web_session_pepper: string | null } | undefined
  ) => Promise<void>
): Promise<PasskeyCredential> {
  const { rpId, expectedOrigins } = getRelyingParty();

  const challenge = await consumeChallenge(challengeId, 'registration');

  if (challenge.kilo_user_id !== kiloUserId) {
    // The options were minted for another user; the stored credential must
    // come from this user's ceremony only.
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  assertPresentedChallenge(response, challenge.challenge);

  const { registrationInfo } = await verifyOrRefuse(() =>
    verifyRegistrationResponse({
      supportedAlgorithmIDs: PASSKEY_REGISTRATION_ALGORITHMS,
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: expectedOrigins,
      expectedRPID: rpId,
      // The options ask for `userVerification: 'preferred'`, so an
      // authenticator that skipped verification is still a legitimate user.
      requireUserVerification: false,
    })
  );

  const { credential, credentialDeviceType, credentialBackedUp, aaguid } = registrationInfo;

  return withWebAuthorityWriter(async tx => {
    const [owner] = await tx
      .select({ web_session_pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, kiloUserId))
      .for('update');

    await authorize(tx, owner);

    const [bound] = await tx
      .select({ kilo_user_id: passkey_credentials.kilo_user_id })
      .from(passkey_credentials)
      .where(eq(passkey_credentials.credential_id, credential.id))
      .limit(1);
    if (bound) {
      // A credential id is unique per user and is never re-bound.
      throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    }

    const [inserted] = await tx
      .insert(passkey_credentials)
      .values({
        kilo_user_id: kiloUserId,
        credential_id: credential.id,
        public_key: isoBase64URL.fromBuffer(credential.publicKey),
        sign_count: credential.counter,
        transports: credential.transports ?? null,
        device_type: credentialDeviceType,
        backed_up: credentialBackedUp,
        aaguid,
        // Enrollment takes no name: a new passkey starts with its authenticator's name where the
        // AAGUID lists one, and stays unnamed (shown as the generic default) otherwise.
        name: describePasskeyAuthenticator({
          aaguid,
          backupEligible: credentialDeviceType === 'multiDevice',
          backedUp: credentialBackedUp,
        }).providerName,
      })
      .returning();

    if (!inserted) {
      throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    }
    await advanceUserAuthorityVersion(tx, kiloUserId);
    return inserted;
  });
}

/**
 * Verify a browser enrollment. `sessionPepper` is the pepper of the browser
 * session that started this request. Account recovery rotates the pepper on
 * the same row before it deletes passkeys. It therefore either commits first,
 * and this registration is refused, or waits for this insert and then deletes
 * the new credential.
 *
 * `emailCode` is the code emailed to the account for this session. It is
 * checked before the ceremony, where a wrong code spends an attempt that a
 * rolled-back transaction would otherwise undo, and it is used inside the
 * insertion transaction, so one code adds at most one passkey. A refused code
 * throws `PasskeyEnrollmentCodeRefusedError`.
 */
export async function verifyRegistration(
  kiloUserId: string,
  challengeId: string,
  response: RegistrationResponseJSON,
  sessionPepper: string | null | undefined,
  emailCode: PasskeyEnrollmentEmailCode
): Promise<PasskeyCredential> {
  const checked = await checkPasskeyEnrollmentCode(emailCode);
  if (checked.status !== 'ok') throw new PasskeyEnrollmentCodeRefusedError(checked);

  return verifyRegistrationWithAuthorization(
    kiloUserId,
    challengeId,
    response,
    async (tx, owner) => {
      if (!owner || !isWebSessionCurrent(sessionPepper, owner)) {
        throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
      }
      const consumed = await consumePasskeyEnrollmentCode(tx, emailCode);
      if (consumed.status !== 'ok') throw new PasskeyEnrollmentCodeRefusedError(consumed);
    }
  );
}

/**
 * Verify a native app enrollment. `consumeAuthorization` redeems the
 * single-use management grant inside the insertion transaction, so a grant is
 * spent only by an enrollment that commits, and a failed attribution, a
 * cancelled ceremony, or a rolled-back insert leaves it usable until it
 * expires.
 *
 * There is no browser session pepper on this path: the native session and the
 * fresh primary proof behind the grant are the authority.
 */
export async function verifyNativeRegistration(
  kiloUserId: string,
  challengeId: string,
  response: RegistrationResponseJSON,
  consumeAuthorization: (tx: DrizzleTransaction) => Promise<boolean>
): Promise<PasskeyCredential> {
  return verifyRegistrationWithAuthorization(kiloUserId, challengeId, response, async tx => {
    if (!(await consumeAuthorization(tx))) {
      throw new PasskeyVerificationError(
        PASSKEY_STEP_UP_ERROR_CODES.passkeyManagementAuthorizationInvalid
      );
    }
  });
}

/**
 * Create usernameless (discoverable credential) authentication options and
 * store the challenge server-side. `allowCredentials` stays empty so the
 * authenticator offers every passkey for this relying party, and the credential
 * — and therefore the user — is resolved from the assertion response.
 */
export async function createAuthenticationOptions(): Promise<AuthenticationOptionsResult> {
  const { rpId } = getRelyingParty();

  const options = await generateAuthenticationOptions({
    rpID: rpId,
    allowCredentials: [],
    userVerification: 'preferred',
  });

  const challengeId = await storeChallenge(options.challenge, 'authentication', null);

  return { challengeId, options };
}

export async function advancePasskeyCounter(
  credential: Pick<PasskeyCredential, 'id' | 'sign_count'>,
  newCounter: number,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const advanced = await fromDb
    .update(passkey_credentials)
    .set({ sign_count: newCounter, last_used_at: sql`NOW()` })
    .where(
      and(
        eq(passkey_credentials.id, credential.id),
        eq(passkey_credentials.sign_count, credential.sign_count)
      )
    )
    .returning({ id: passkey_credentials.id });

  return advanced.length === 1;
}

/**
 * Compare a presented WebAuthn `userHandle` against the credential owner's
 * registered handle: the SHA-256 of the Kilo user id, as sent as `user.id` in
 * {@link createRegistrationOptions}. An absent or empty handle is accepted
 * because native bridges may omit it; a non-empty handle must match exactly.
 */
export function presentedUserHandleMatchesUser(
  presentedUserHandle: unknown,
  kiloUserId: string
): boolean {
  if (
    presentedUserHandle === undefined ||
    presentedUserHandle === null ||
    presentedUserHandle === ''
  ) {
    return true;
  }
  if (typeof presentedUserHandle !== 'string') return false;
  try {
    const presented = isoBase64URL.toBuffer(presentedUserHandle);
    const expected = createHash('sha256').update(kiloUserId).digest();
    return presented.length === expected.length && Buffer.from(presented).equals(expected);
  } catch {
    return false;
  }
}

/**
 * Verify a passkey assertion against its stored challenge.
 *
 * Refuses a challenge that is missing, consumed or expired, refuses an unknown
 * credential, refuses an assertion that does not verify against the stored
 * public key with this configuration's origin/rpId, and refuses a signature
 * counter that did not advance once the authenticator started counting.
 *
 * `onCredentialOwner` learns the account of a stored credential as soon as the
 * assertion names one, so a refusal after that point can be attributed to it.
 * The callers settle the verified counter before using the owner.
 */
async function verifyAuthenticationAssertion(
  challengeId: string,
  response: AuthenticationResponseJSON,
  onCredentialOwner?: (kiloUserId: string) => void,
  webOrigin?: string
) {
  // The route hands the assertion over straight from an untrusted body, and the
  // credential id below is used as a query parameter before the WebAuthn
  // library ever validates the response. A non-string id is not a credential
  // this relying party stored, and the challenge must not be burned for it.
  const credentialId: unknown = response.id;
  if (typeof credentialId !== 'string' || credentialId.length === 0) {
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  const { rpId, expectedOrigins } =
    webOrigin === undefined
      ? getRelyingParty()
      : { rpId: nextAuthRelyingParty().rpId, expectedOrigins: webOrigin };

  const challenge = await consumeChallenge(challengeId, 'authentication');

  assertPresentedChallenge(response, challenge.challenge);

  const [credential] = await db
    .select()
    .from(passkey_credentials)
    .where(eq(passkey_credentials.credential_id, credentialId))
    .limit(1);
  if (!credential) {
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.unknownCredential);
  }
  onCredentialOwner?.(credential.kilo_user_id);

  const presentedUserHandle = (response.response as { userHandle?: unknown } | undefined)
    ?.userHandle;
  if (!presentedUserHandleMatchesUser(presentedUserHandle, credential.kilo_user_id)) {
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  const { authenticationInfo } = await verifyOrRefuse(() =>
    verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: expectedOrigins,
      expectedRPID: rpId,
      credential: {
        id: credential.credential_id,
        publicKey: isoBase64URL.toBuffer(credential.public_key),
        counter: credential.sign_count,
        transports: credential.transports ?? undefined,
      },
      // Match the `userVerification: 'preferred'` request options.
      requireUserVerification: false,
    })
  );

  if (credential.sign_count !== 0 && authenticationInfo.newCounter <= credential.sign_count) {
    // The counter only moves forward; a lower or equal value is a replayed
    // assertion from a cloned authenticator.
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  return { credential, newCounter: authenticationInfo.newCounter };
}

async function commitAuthenticationCounter(
  credential: PasskeyCredential,
  newCounter: number,
  fromDb: DrizzleConnection
): Promise<void> {
  if (!(await advancePasskeyCounter(credential, newCounter, fromDb))) {
    throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }
}

export async function verifyAuthentication(
  challengeId: string,
  response: AuthenticationResponseJSON,
  onCredentialOwner?: (kiloUserId: string) => void
): Promise<{ ticket: string }> {
  const { credential, newCounter } = await verifyAuthenticationAssertion(
    challengeId,
    response,
    onCredentialOwner
  );

  // Advance the counter as a compare-and-set against the value that was
  // verified, and mint the ticket in the same transaction. A concurrent
  // assertion for the same credential read the same counter and reaches this
  // write with a stale expectation, so it updates no row: only the assertion
  // that won the row is allowed to mint a ticket.
  //
  // Lock the owning account row FIRST (matching `resetAccountToMagicLink`,
  // `revokeWebSessions`, `deletePasskey`, and `consumeSignInTicket`:
  // `kilocode_users` -> `passkey_credentials` -> `passkey_sign_in_tickets`) so
  // sign-out-everywhere (`revokeWebSessions`, which locks only `kilocode_users`
  // before deleting unconsumed tickets) and account recovery cannot race with
  // this mint and leave a pre-sign-out ticket alive after commit.
  const ticket = await db.transaction(async tx => {
    const [owner] = await tx
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, credential.kilo_user_id))
      .for('update')
      .limit(1);
    if (!owner) {
      throw new PasskeyVerificationError('UNKNOWN_CREDENTIAL');
    }
    await commitAuthenticationCounter(credential, newCounter, tx);
    return createSignInTicket(credential.kilo_user_id, tx);
  });
  return { ticket };
}

/**
 * Verify the owner for an existing Web session, without issuing a sign-in
 * ticket, and name the credential that verified. A caller that parks the
 * result (a browser continuation) stores the credential id beside the owner
 * and rechecks {@link passkeyCredentialExists} before it finishes, so a
 * passkey deleted after verification cannot complete the parked flow.
 */
export async function verifyAuthenticationOwnerCredential(
  challengeId: string,
  response: AuthenticationResponseJSON,
  appOrigin: string,
  onCredentialOwner?: (kiloUserId: string) => void
): Promise<{ userId: string; credentialId: string }> {
  const { credential, newCounter } = await verifyAuthenticationAssertion(
    challengeId,
    response,
    onCredentialOwner,
    appOrigin
  );
  await commitAuthenticationCounter(credential, newCounter, db);
  return { userId: credential.kilo_user_id, credentialId: credential.credential_id };
}

/** Verify the owner for an existing Web session, without issuing a sign-in ticket. */
export async function verifyAuthenticationOwner(
  challengeId: string,
  response: AuthenticationResponseJSON,
  appOrigin: string,
  onCredentialOwner?: (kiloUserId: string) => void
): Promise<string> {
  const { userId } = await verifyAuthenticationOwnerCredential(
    challengeId,
    response,
    appOrigin,
    onCredentialOwner
  );
  return userId;
}

/** Whether the named credential still belongs to the user. */
export async function passkeyCredentialExists(
  kiloUserId: string,
  credentialId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: passkey_credentials.id })
    .from(passkey_credentials)
    .where(
      and(
        eq(passkey_credentials.kilo_user_id, kiloUserId),
        eq(passkey_credentials.credential_id, credentialId)
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Derive the stored digest of a sign-in ticket. The ticket itself is never
 * stored: issuance writes this digest and redemption looks the row up by it,
 * so both read the one derivation and cannot disagree.
 */
function hashSignInTicket(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

/**
 * Mint a one-time sign-in ticket for a verified passkey assertion. Returns the
 * plaintext ticket and stores only its SHA-256 hash: the ticket is the proof
 * that a WebAuthn assertion verified, and the sign-in provider exchanges it for
 * a session.
 */
export async function createSignInTicket(
  kiloUserId: string,
  fromDb: DrizzleConnection = db
): Promise<string> {
  const ticket = randomBytes(32).toString('hex');
  const ticket_hash = hashSignInTicket(ticket);

  await fromDb.insert(passkey_sign_in_tickets).values({
    ticket_hash,
    kilo_user_id: kiloUserId,
    expires_at: new Date(Date.now() + SIGN_IN_TICKET_TTL_MS).toISOString(),
  });

  return ticket;
}

/**
 * Read a sign-in ticket without redeeming it, so a caller can resolve which
 * account the ticket names before committing to an irreversible step. The
 * digest derivation is the one `consumeSignInTicket` uses, so the two can
 * never disagree about which row a ticket denotes. A redeemed or expired
 * ticket reads as absent.
 */
export async function readSignInTicket(ticket: string): Promise<PasskeySignInTicket | null> {
  const ticket_hash = hashSignInTicket(ticket);

  const [row] = await db
    .select()
    .from(passkey_sign_in_tickets)
    .where(
      and(
        eq(passkey_sign_in_tickets.ticket_hash, ticket_hash),
        isNull(passkey_sign_in_tickets.consumed_at),
        sql`${passkey_sign_in_tickets.expires_at} > NOW()`
      )
    );

  return row ?? null;
}

/**
 * Read a sign-in ticket with its owning account and live SSO authority in one
 * primary SELECT, without redeeming it. A ticket whose user row is gone reads
 * as `user: null` so the caller can still attribute the refusal to the ticket's
 * `kilo_user_id`. `ssoAuthority` is undefined when {@link ssoAuthorityForUser}
 * cannot decide from this read, so the SSO check falls back to its live
 * resolver.
 */
export async function readSignInTicketWithUserAndSsoAuthority(ticket: string): Promise<{
  ticket: PasskeySignInTicket;
  user: User | null;
  ssoAuthority: SsoDomainAuthority | undefined;
} | null> {
  const ticket_hash = hashSignInTicket(ticket);
  const ssoClaims = ssoClaimsLateral(db);

  const [row] = await db
    .select({
      ticket: passkey_sign_in_tickets,
      user: kilocode_users,
      ssoClaims: ssoClaims.claims,
      ssoDomain: userEmailDomain,
    })
    .from(passkey_sign_in_tickets)
    .leftJoin(kilocode_users, eq(kilocode_users.id, passkey_sign_in_tickets.kilo_user_id))
    .leftJoinLateral(ssoClaims, ssoClaimsJoinCondition)
    .where(
      and(
        eq(passkey_sign_in_tickets.ticket_hash, ticket_hash),
        isNull(passkey_sign_in_tickets.consumed_at),
        sql`${passkey_sign_in_tickets.expires_at} > NOW()`
      )
    );

  if (!row) return null;
  const user = row.user ?? null;
  return {
    ticket: row.ticket,
    user,
    ssoAuthority: ssoAuthorityForUser(user, row.ssoClaims, row.ssoDomain),
  };
}

/**
 * A redeemed passkey sign-in ticket paired with the owning account's
 * `web_session_pepper` captured under the same transaction lock that redeemed
 * the ticket.
 */
export type ConsumedPasskeySignInTicket = PasskeySignInTicket & {
  webSessionPepperAtConsume: string | null;
};

/**
 * Redeem a sign-in ticket and capture the owning account's `web_session_pepper`
 * in one transaction. A ticket is usable exactly once, and never after its
 * two-minute expiry.
 *
 * Lock order matches `resetAccountToMagicLink`, `blockUsers`, `deletePasskey`,
 * and `lockDeviceSessionOwner` (`kilocode_users` -> `passkey_sign_in_tickets`)
 * so a concurrent passkey sign-in and account recovery serialize instead of
 * deadlocking (40P01): peek the ticket's `kilo_user_id` without locking, lock
 * the owning account row `FOR UPDATE` to capture its pepper, then conditionally
 * consume the ticket. If recovery committed first, it deleted the unconsumed
 * ticket and the conditional UPDATE matches no row; if this redemption locked
 * the account row first, it captures the pre-recovery pepper so a recovery
 * landing before JWT issuance is rejected instead of laundered.
 *
 * `fromDb` lets a caller redeem the ticket inside the transaction that it
 * guards, so a redemption lost to a concurrent winner also rolls back that
 * transaction's writes (defaults to the pool, matching `createSignInTicket`).
 */
export async function consumeSignInTicket(
  ticket: string,
  fromDb: DrizzleConnection = db
): Promise<ConsumedPasskeySignInTicket | null> {
  const ticket_hash = hashSignInTicket(ticket);

  async function redeem(tx: DrizzleTransaction): Promise<ConsumedPasskeySignInTicket | null> {
    const [candidate] = await tx
      .select({ kilo_user_id: passkey_sign_in_tickets.kilo_user_id })
      .from(passkey_sign_in_tickets)
      .where(
        and(
          eq(passkey_sign_in_tickets.ticket_hash, ticket_hash),
          isNull(passkey_sign_in_tickets.consumed_at),
          sql`${passkey_sign_in_tickets.expires_at} > clock_timestamp()`
        )
      )
      .limit(1);

    if (!candidate) {
      return null;
    }

    const [account] = await tx
      .select({ web_session_pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .for('update')
      .where(eq(kilocode_users.id, candidate.kilo_user_id))
      .limit(1);

    const [row] = await tx
      .update(passkey_sign_in_tickets)
      .set({ consumed_at: sql`clock_timestamp()` })
      .where(
        and(
          eq(passkey_sign_in_tickets.ticket_hash, ticket_hash),
          isNull(passkey_sign_in_tickets.consumed_at),
          sql`${passkey_sign_in_tickets.expires_at} > clock_timestamp()`
        )
      )
      .returning();

    if (!row) {
      return null;
    }

    return {
      ...row,
      webSessionPepperAtConsume: account?.web_session_pepper ?? null,
    };
  }

  if ('rollback' in fromDb) {
    return redeem(fromDb);
  }
  return fromDb.transaction(redeem);
}

/** Rows one expired passkey-row delete statement removes at most. */
export const PASSKEY_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one expired-passkey cleanup run issues at most per table. */
export const PASSKEY_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete passkey rows that can no longer authorize anything, under one cutoff.
 *
 * Challenges: both ceremonies mint rows, and the usernameless ones carry no
 * user id, so account deletion cannot reach them; this is what keeps the table
 * bounded. Only rows past their five-minute expiry are removed, so a ceremony
 * in flight is never cut short.
 *
 * Sign-in tickets: a ticket is single-use and expires two minutes after it is
 * minted, and redemption only marks it consumed, so without this every passkey
 * sign-in would retain a user-linked row forever. Only rows past their expiry
 * are removed, so a redemption in flight is never cut short.
 *
 * Management authorizations: the same single-use, five-minute shape. Rows past
 * expiry can authorize nothing, so they are removed under the same cutoff.
 */
export async function cleanupExpiredPasskeyRows(): Promise<{
  challenges: number;
  tickets: number;
  managementAuthorizations: number;
}> {
  const cutoff = new Date().toISOString();

  let challenges = 0;
  for (let batch = 0; batch < PASSKEY_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${passkey_challenges}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${passkey_challenges}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${PASSKEY_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    challenges += batchDeleted;
    if (batchDeleted < PASSKEY_CLEANUP_BATCH_SIZE) break;
  }

  let tickets = 0;
  for (let batch = 0; batch < PASSKEY_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${passkey_sign_in_tickets}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${passkey_sign_in_tickets}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${PASSKEY_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    tickets += batchDeleted;
    if (batchDeleted < PASSKEY_CLEANUP_BATCH_SIZE) break;
  }

  const managementAuthorizations = await deleteExpiredPasskeyManagementAuthorizations(cutoff);

  return { challenges, tickets, managementAuthorizations };
}

/** Passkeys registered by a user, newest first. */
export async function listPasskeysForUser(kiloUserId: string): Promise<PasskeyCredential[]> {
  return db
    .select()
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, kiloUserId))
    .orderBy(desc(passkey_credentials.created_at));
}

/**
 * Delete one of the user's passkeys. Scoped to the user so a caller can never
 * touch another user's credential, even with a known credential id. Returns
 * the deleted passkey, or null when no such credential belonged to the user.
 */
export async function deletePasskey(
  kiloUserId: string,
  credentialId: string,
  fromDb: DrizzleConnection = db
): Promise<{ id: string; name: string | null } | null> {
  async function remove(executor: DrizzleTransaction) {
    // Lock the account row BEFORE deleting passkeys to match account-recovery.ts lock order.
    await executor
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, kiloUserId))
      .for('update');
    const deleted = await deletePasskeyRow(executor, kiloUserId, credentialId);
    if (deleted) {
      if (webAuthorityEnabled()) {
        await enqueueUserAuthority(
          executor,
          kiloUserId,
          credentialRemovalAuthorityEvent(
            { kind: 'passkey', credential_id: credentialId },
            `user:${kiloUserId}`
          )
        );
      } else {
        await revokeInternalReadProxyForSubjects(executor, [kiloUserId], 'permission_revoked');
      }
    }
    return deleted ?? null;
  }
  if ('rollback' in fromDb) {
    return remove(fromDb);
  }
  return webAuthorityEnabled()
    ? withWebAuthorityWriter(remove, { database: fromDb })
    : fromDb.transaction(remove);
}

async function deletePasskeyRow(tx: DrizzleConnection, userId: string, credentialId: string) {
  // oxlint-disable-next-line drizzle/credential-delete-owner -- credential-removal passkey, queued by both callers
  const [row] = await tx
    .delete(passkey_credentials)
    .where(
      and(
        eq(passkey_credentials.kilo_user_id, userId),
        eq(passkey_credentials.credential_id, credentialId)
      )
    )
    .returning({ id: passkey_credentials.id, name: passkey_credentials.name });
  if (row) {
    // Proofs store no credential id, so a deleted (compromised) passkey's
    // unconsumed tickets and management grants would stay redeemable until
    // expiry. Deleting the user's live proofs in the same transaction keeps
    // the invariant deleteUserPasskeys already applies to every credential.
    await tx
      .delete(passkey_sign_in_tickets)
      .where(
        and(
          eq(passkey_sign_in_tickets.kilo_user_id, userId),
          isNull(passkey_sign_in_tickets.consumed_at)
        )
      );
    await tx
      .delete(passkey_management_authorizations)
      .where(
        and(
          eq(passkey_management_authorizations.kilo_user_id, userId),
          isNull(passkey_management_authorizations.consumed_at)
        )
      );
  }
  return row ?? null;
}

export async function removeHeldPasskey(params: {
  userId: string;
  credentialId: string;
  authorize: (tx: DrizzleTransaction, consume: boolean) => Promise<boolean>;
}) {
  const { userId, credentialId } = params;
  const effects = [
    credentialRemovalAuthorityEvent(
      { kind: 'passkey', credential_id: credentialId },
      `user:${userId}`
    ),
  ];
  return runHeldWebAuthorityMutation({
    subject: userId,
    async plan(tx) {
      if (!(await params.authorize(tx, false))) throw new WebAuthorityHoldUnavailable();
      const [row] = await tx
        .select({ id: passkey_credentials.id, createdAt: passkey_credentials.created_at })
        .from(passkey_credentials)
        .where(
          and(
            eq(passkey_credentials.kilo_user_id, userId),
            eq(passkey_credentials.credential_id, credentialId)
          )
        )
        .for('update');
      return row
        ? { mutation: ['passkey-remove', row.id, row.createdAt, credentialId], effects }
        : null;
    },
    async apply(tx) {
      if (!(await params.authorize(tx, true))) throw new WebAuthorityHoldUnavailable();
      const row = await deletePasskeyRow(tx, userId, credentialId);
      return { value: row, effects: row ? effects : [] };
    },
  });
}

/**
 * Rename one of the user's passkeys. Scoped to the user; returns null when no
 * such credential belongs to them.
 */
export async function renamePasskey(
  kiloUserId: string,
  credentialId: string,
  name: string,
  fromDb: DrizzleConnection = db
): Promise<PasskeyCredential | null> {
  const [updated] = await fromDb
    .update(passkey_credentials)
    .set({ name })
    .where(
      and(
        eq(passkey_credentials.kilo_user_id, kiloUserId),
        eq(passkey_credentials.credential_id, credentialId)
      )
    )
    .returning();

  return updated ?? null;
}

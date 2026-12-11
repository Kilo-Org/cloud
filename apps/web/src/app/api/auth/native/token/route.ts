import { legacyCredentialIssuanceRefusal } from '@/lib/auth/legacy-credential-issuance';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import {
  verifyNativeAppleIdToken,
  verifyNativeGoogleIdToken,
  exchangeNativeGoogleAuthCode,
  NativeIdTokenError,
  NonceStoreUnavailableError,
} from '@/lib/auth/native-id-tokens';
import { AppleJwtClientError } from '@/lib/auth/apple-jwks';
import {
  reserveSignInCode,
  commitSignInCode,
  releaseSignInCode,
  consumeSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import {
  hosted_domain_specials,
  SIGNUP_STEP_UP_METHODS,
} from '@kilocode/web-shared/lib/auth/constants';
import { consumeSignInTicket, readSignInTicket } from '@/lib/auth/passkey';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  createOrUpdateUser,
  findUserBySignInCodeEmail,
  findUserIdByAuthProvider,
  type CreateOrUpdateUserArgs,
  type CreateOrUpdateUserResult,
} from '@/lib/user';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { googleEmailIsAuthoritative } from '@kilocode/uts-contracts';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type { User } from '@kilocode/db/schema';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  classifyAdmissionPayload,
  countAdmissionCondition,
  reportAttestedKeyCollision,
  requireAdmissionPayload,
  verifyAdmissionAsync,
  persistAttestedKey,
  KeyCollisionError,
  type VerifyAdmissionOk,
} from '@/lib/auth/native-admission';
import {
  startNativeTokenTelemetry,
  type NativeTokenTelemetry,
} from '@/lib/auth/native-admission-telemetry';
import {
  createDeviceSession,
  issueSessionCredentials,
  createDeviceSessionWithAttestedKey,
  createDeviceSessionWithCredentials,
  revokeDeviceSession,
  type DeviceSessionClaim,
} from '@/lib/auth/device-sessions';
import { credentialIssuanceRecorder } from '@/lib/auth/credential-issuance-receipts';
import {
  isNativeTokenAddressRateLimited,
  isNativeTokenUserRateLimited,
} from '@/lib/auth/native-token-rate-limit';
import {
  createPendingLinkForDifferentOAuth,
  resolvePendingLinkForUser,
  summarizePendingLink,
  type PendingLinkResult,
} from '@/lib/auth/pending-link';
import { captureMessage } from '@sentry/nextjs';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';
import { nativeSignInDevice } from '@/lib/auth/sign-in-context';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';

const posthogClient = PostHogClient();

// Bad/expired ID tokens are a 401; JWKS-fetch or network failures during verification are
// server faults and must surface as 500, not be misreported as an invalid token.
function isInvalidNativeTokenError(error: unknown): boolean {
  return error instanceof NativeIdTokenError || error instanceof AppleJwtClientError;
}

/**
 * A session minted for a sign-in that ends without delivering its credentials
 * stays revocable, and a failed revoke must not replace the original outcome.
 */
async function revokeAbandonedSession(sessionId: string | undefined) {
  if (!sessionId) {
    return;
  }
  try {
    await revokeDeviceSession(sessionId, 'sign_in_not_completed');
  } catch {
    captureMessage('native_token_session_cleanup_failed');
  }
}

function eligibilityResponse(
  eligibility: Exclude<Awaited<ReturnType<typeof checkDomainSignInEligibility>>, { ok: true }>
) {
  return NextResponse.json(
    {
      error: eligibility.errorCode,
      ...(eligibility.ssoOrganizationId
        ? { ssoOrganizationId: eligibility.ssoOrganizationId }
        : {}),
    },
    { status: eligibility.status }
  );
}

/**
 * A refused user settlement. An unavailable signup is retryable (503); a step-up names the
 * sign-in methods that can finish the signup.
 */
async function settlementFailureResponse(
  failure: Extract<CreateOrUpdateUserResult, { success: false }>,
  args?: CreateOrUpdateUserArgs
) {
  if (failure.error === 'DIFFERENT-OAUTH' && args) {
    const created = await createPendingLinkForDifferentOAuth(args, failure);
    if (created) {
      const summary = await summarizePendingLink(created.pendingLink);
      return NextResponse.json(
        {
          error: failure.error,
          pendingLink: {
            token: created.secret,
            provider: summary.provider,
            email: summary.email,
            methods: summary.methods,
            emailCode: summary.emailCode,
            expiresAt: summary.expiresAt,
          },
        },
        { status: 403 }
      );
    }
  }
  if (failure.error === 'SIGNUP-STEP-UP') {
    return NextResponse.json({ error: failure.error, methods: failure.methods }, { status: 403 });
  }
  // Shipped apps only understand step-up, which offers their native Google and Apple sign-in.
  if (failure.error === 'EMAIL-SIGNUP-DISABLED') {
    return NextResponse.json(
      { error: 'SIGNUP-STEP-UP', methods: [...SIGNUP_STEP_UP_METHODS] },
      { status: 403 }
    );
  }
  return NextResponse.json(
    { error: failure.error },
    { status: failure.error === 'SIGNUP-UNAVAILABLE' ? 503 : 403 }
  );
}

/**
 * A rate-limited account. Counted once the sign-in has resolved its account and
 * before any device session or refresh token is written, so a caller that
 * outruns the firewall rule leaves no credential rows behind.
 */
async function userRateLimitResponse(request: Request, kiloUserId: string) {
  if (await isNativeTokenUserRateLimited(request, kiloUserId)) {
    return NextResponse.json({ error: 'RATE_LIMITED' }, { status: 429 });
  }
  return undefined;
}

/**
 * Checks a sign-in whose credentials this response delivers for a new device
 * on a new network. The check runs after the response and never fails it.
 */
function checkNativeSignIn(
  request: Request,
  user: User,
  method: string,
  admission: VerifyAdmissionOk
) {
  return scheduleNewSignInCheck({
    user,
    method,
    device: nativeSignInDevice(admission),
    headers: request.headers,
  });
}

/**
 * Refuses a provider identity whose account is blocked or not eligible. The
 * account it names becomes the attempt's subject, so a refusal row carries
 * that account and its email.
 */
async function checkExistingProviderAccount(
  provider: 'apple' | 'google',
  providerAccountId: string,
  attempt: AuthAuditAttempt
) {
  const userId = await findUserIdByAuthProvider(provider, providerAccountId);
  if (!userId) {
    return undefined;
  }
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Auth provider references missing user ${userId}`);
  }
  attempt.userId = user.id;
  attempt.email = user.google_user_email;
  if (isBlockedAccount(user)) {
    return NextResponse.json({ error: 'BLOCKED' }, { status: 403 });
  }
  const eligibility = await checkDomainSignInEligibility(user.google_user_email);
  return eligibility.ok ? undefined : eligibilityResponse(eligibility);
}

/**
 * Mint the 30-day credential returned to a sign-in that does not receive a
 * refresh pair. The response shape stays the same, and the credential carries
 * the device session resolved by the caller.
 */
async function legacyTokenResponse(params: {
  user: User;
  deviceSessionId: string;
  created: boolean;
  pendingLink?: PendingLinkResult;
}) {
  captureMessage('native_token_legacy_long_lived_count: 1');
  const token = await generateApiToken(
    params.user,
    { deviceSessionId: params.deviceSessionId },
    { expiresIn: TOKEN_EXPIRY.thirtyDays }
  );
  // The session is committed and the 30-day key signed before this response exists.
  const response = NextResponse.json(
    {
      token,
      created: params.created,
      ...(params.pendingLink ? { pendingLink: params.pendingLink } : {}),
    },
    { status: 200 }
  );
  const record = credentialIssuanceRecorder();
  if (record) {
    await record({ route: 'native_token', returnedRefresh: false });
  }
  return response;
}

const pendingLinkTokenSchema = z.string().trim().min(1).max(512).optional();

const requestSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('apple'),
    idToken: z.string(),
    fullName: z.string().optional(),
    nonce: z.string().optional(),
    supportsRefresh: z.boolean().optional(),
    admission: z.unknown().optional(),
    pendingLinkToken: pendingLinkTokenSchema,
  }),
  z.object({
    provider: z.literal('google'),
    idToken: z.string().optional(),
    serverAuthCode: z.string().optional(),
    googleClientId: z.string().optional(),
    supportsRefresh: z.boolean().optional(),
    admission: z.unknown().optional(),
    pendingLinkToken: pendingLinkTokenSchema,
  }),
  z.object({
    provider: z.literal('email'),
    email: z.string().email(),
    code: z.string(),
    challengeId: z.string().uuid().optional(),
    supportsRefresh: z.boolean().optional(),
    admission: z.unknown().optional(),
    pendingLinkToken: pendingLinkTokenSchema,
  }),
  z.object({
    // A passkey ticket is minted by the passkey authenticate route after the
    // WebAuthn assertion verified server-side; it is redeemed exactly once.
    provider: z.literal('passkey'),
    ticket: z.string(),
    supportsRefresh: z.boolean().optional(),
    pendingLinkToken: pendingLinkTokenSchema,
  }),
]);

/**
 * Native (mobile) sign-in token exchange. Verifies an Apple/Google ID token, an
 * email sign-in code, or a passkey sign-in ticket, creates or updates the user,
 * and mints an API token.
 *
 * Every request must prove the device is attested. The order is:
 *   1. Admission gate: a missing or malformed proof is refused with 403.
 *   2. Admission verification: the App Attest or Play Integrity proof is
 *      verified before any provider call, OTP reservation, ticket consumption,
 *      or user settlement, so a refusal precedes every side effect.
 *   3. Provider identity verification.
 *   4. User settlement (createOrUpdateUser).
 *   5. Key persistence (after settlement, binds key to user id).
 *
 * A passkey ticket skips steps 4 and 5: the ticket is a live proof that a
 * WebAuthn assertion verified server-side, so the user exists already and no
 * account settlement or attested-key binding applies.
 *
 * Response contract (frozen — mobile client is built against it):
 *   200 { token, refreshToken?, expiresIn?, created? }
 *   401 { error: 'INVALID_TOKEN' }
 *   401 { error: 'INVALID_CODE' }
 *   401 { error: 'INVALID_TICKET' }
 *   425 { error: 'CODE_IN_PROGRESS' }
 *   429 { error: 'TOO_MANY_ATTEMPTS' }
 *   429 { error: 'RATE_LIMITED' }
 *   503 { error: 'NONCE_STORE_UNAVAILABLE' }
 *   403/503 { error: 'BLOCKED' | 'SSO_ERROR', ssoOrganizationId? }
 *   403 { error: AuthErrorType }
 *   403 { error: 'ADMISSION_REQUIRED', recovery?: 'IOS_ASSERTION_UNKNOWN_KEY' }
 *       `recovery` appears only when the device's assertion named a key id this
 *       database has never seen, and only before any provider call, OTP
 *       reservation, ticket consumption, or settlement. The client may drop its
 *       stored key id and retry once with a fresh proof; no other refusal
 *       carries the field.
 *   400 invalid request body
 *   500 admission provider or identity provider infrastructure error
 */
export const POST = withRestTiming('/api/auth/native/token', async (request: Request) => {
  // One record per request for the allowlisted mobile cohort. Created before
  // any branch so an early refusal is counted too; every call is a no-op for
  // other clients. A thrown request is still recorded, as the 500 it surfaces.
  const telemetry = startNativeTokenTelemetry(request);
  // One audit row per request, success or the refusal code the response carries.
  const attempt: AuthAuditAttempt = { action: 'auth.sign_in', metadata: { client: 'native' } };
  try {
    const response = await auditAuthRoute(
      authAuditRequestFromHeaders(request.headers, '/api/auth/native/token'),
      attempt,
      () => runNativeTokenExchange(request, telemetry, attempt)
    );
    telemetry.emit(response.status);
    return response;
  } catch (error) {
    telemetry.emit(500);
    throw error;
  }
});

async function runNativeTokenExchange(
  request: Request,
  telemetry: NativeTokenTelemetry,
  attempt: AuthAuditAttempt
): Promise<Response> {
  const refusal = legacyCredentialIssuanceRefusal();
  if (refusal) {
    telemetry.requestRejected('legacy_credential_issuance_retired');
    return refusal;
  }

  // A body that did not parse is a transport error; a body that parsed but did
  // not match the schema is a request error. They stay separate so neither is
  // reported as an admission stage.
  let parsed = true;
  const body = await request.json().catch(() => {
    parsed = false;
    return undefined;
  });
  const validation = requestSchema.safeParse(body);

  if (!validation.success) {
    telemetry.requestRejected(parsed ? 'invalid_request' : 'invalid_json');
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const data = validation.data;
  attempt.method = data.provider;

  // ── Step 0: Client-address rate limit ────────────────────────────────────
  // Counted before the admission gate so one address cannot spend the provider
  // calls that admission and identity verification make. Only a rule that
  // answered may let the exchange through: a rule that is not configured
  // refuses here, before any of that work, and is reported.
  if (await isNativeTokenAddressRateLimited(request)) {
    telemetry.addressRateLimited();
    return NextResponse.json({ error: 'RATE_LIMITED' }, { status: 429 });
  }

  // ── Step 1: Admission gate ───────────────────────────────────────────────
  const admissionPayload = requireAdmissionPayload(body);
  if (!admissionPayload) {
    countAdmissionCondition('native_admission_missing');
    // Only a refused request pays for this second classification: it names the
    // shape rule that refused, so a record separates an absent field from a
    // malformed one. The gate above decided; nothing here changes the response.
    const refusal = classifyAdmissionPayload(body['admission']);
    // A gate that refused without a matching shape rule cannot happen in
    // production (both call the same classifier); leaving the branch
    // unrecorded surfaces it as `incomplete` instead of inventing a reason.
    if (!refusal.ok) telemetry.admissionMissing(refusal.reason);
    return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
  }

  // ── Step 2: Verify the proof ─────────────────────────────────────────────
  // A refused verdict is a 403. A provider fault is retryable, so it must not
  // be reported as a refusal of the device.
  let admissionVerification: VerifyAdmissionOk;
  try {
    const verified = await verifyAdmissionAsync(admissionPayload);
    if (!verified.ok) {
      countAdmissionCondition('native_admission_refused');
      telemetry.admissionRefused(verified.detail);
      return NextResponse.json(
        {
          error: verified.errorCode,
          ...(verified.recovery ? { recovery: verified.recovery } : {}),
        },
        { status: 403 }
      );
    }
    admissionVerification = verified;
    telemetry.admissionPassed(verified.platform);
  } catch {
    captureMessage('native_admission_unavailable');
    telemetry.admissionProviderFault();
    return NextResponse.json({ error: 'INTERNAL_ERROR' }, { status: 500 });
  }

  // A proof bound to a key that already belongs to an account cannot create a
  // second one. Checked before settlement so a collision never leaves a user
  // row or a Stripe customer behind.
  const verifyNewAccountAdmission = () => Promise.resolve(!admissionVerification.existingKeyUserId);

  // ── Step 3: Provider identity verification ───────────────────────────────
  let args: CreateOrUpdateUserArgs;
  let autoLinkToExistingUser: boolean;

  if (data.provider === 'passkey') {
    // The ticket is the identity proof: it was minted only after a WebAuthn
    // assertion verified against a server-stored challenge. It is read here and
    // redeemed only once this request is going to succeed, so a refusal or a
    // provider fault below leaves the client's only proof usable.
    const ticket = await readSignInTicket(data.ticket);
    if (!ticket) {
      return NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 });
    }

    const user = await findUserById(ticket.kilo_user_id);
    attempt.userId = ticket.kilo_user_id;
    attempt.email = user?.google_user_email ?? null;
    if (!user) {
      return NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 });
    }

    if (isBlockedAccount(user)) {
      return NextResponse.json({ error: 'BLOCKED' }, { status: 403 });
    }

    // Same forced-SSO and blacklist gate every other native provider passes.
    const eligibility = await checkDomainSignInEligibility(user.google_user_email);
    if (!eligibility.ok) {
      return eligibilityResponse(eligibility);
    }

    // Fall into the same device-session issuance the other providers use.
    // `created` is always false: a passkey belongs to an existing user.
    const rateLimited = await userRateLimitResponse(request, user.id);
    if (rateLimited) {
      return rateLimited;
    }

    let sessionId: string | undefined;

    try {
      // The redemption is the session's claim: it runs after the insert (and
      // the cap enforcement) inside the session's transaction, so a lost
      // redemption rolls the session back and resolves to null with nothing
      // left to revoke — the session-limit eviction rides the same rollback.
      const claim: DeviceSessionClaim = tx => consumeSignInTicket(data.ticket, tx);

      if (data.supportsRefresh) {
        const credentials = await createDeviceSessionWithCredentials({
          userId: user.id,
          userAgent: request.headers.get('user-agent') ?? undefined,
          user,
          claim,
        });
        if (!credentials) {
          return NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 });
        }
        sessionId = credentials.sessionId;
        // The pending link is resolved only after the redemption settled and
        // the session committed — the email branch's ordering, so the link is
        // claimed by the request that owns the ticket.
        const pendingLink = await resolvePendingLinkForUser(data.pendingLinkToken, user.id);
        await checkNativeSignIn(request, user, 'passkey', admissionVerification);

        // The ticket redemption and the session pair committed before this response exists.
        const response = NextResponse.json(
          {
            token: credentials.token,
            refreshToken: credentials.refreshToken,
            expiresIn: credentials.expiresIn,
            created: false,
            ...(pendingLink ? { pendingLink } : {}),
          },
          { status: 200 }
        );
        const record = credentialIssuanceRecorder();
        if (record) {
          await record({ route: 'native_token', returnedRefresh: true });
        }
        return response;
      }

      const session = await createDeviceSession({
        userId: user.id,
        userAgent: request.headers.get('user-agent') ?? undefined,
        claim,
      });
      if (!session) {
        return NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 });
      }
      sessionId = session;
      const pendingLink = await resolvePendingLinkForUser(data.pendingLinkToken, user.id);
      await checkNativeSignIn(request, user, 'passkey', admissionVerification);

      return await legacyTokenResponse({
        user,
        deviceSessionId: sessionId,
        created: false,
        ...(pendingLink ? { pendingLink } : {}),
      });
    } catch (error) {
      await revokeAbandonedSession(sessionId);
      throw error;
    }
  }

  if (data.provider === 'apple') {
    let verified;
    try {
      verified = await verifyNativeAppleIdToken(data.idToken, data.nonce);
    } catch (error) {
      if (error instanceof NonceStoreUnavailableError) {
        return NextResponse.json({ error: 'NONCE_STORE_UNAVAILABLE' }, { status: 503 });
      }
      if (!isInvalidNativeTokenError(error)) {
        throw error;
      }
      return NextResponse.json({ error: 'INVALID_TOKEN' }, { status: 401 });
    }

    // The presented address until an account is resolved.
    attempt.email = verified.email;
    const eligibility = await checkDomainSignInEligibility(verified.email);
    if (!eligibility.ok) {
      return eligibilityResponse(eligibility);
    }
    const existingAccountResponse = await checkExistingProviderAccount(
      'apple',
      verified.sub,
      attempt
    );
    if (existingAccountResponse) {
      return existingAccountResponse;
    }

    args = {
      google_user_email: verified.email,
      google_user_name: data.fullName ?? verified.email.split('@')[0],
      google_user_image_url: '',
      hosted_domain: hosted_domain_specials.apple,
      provider: 'apple',
      provider_account_id: verified.sub,
      display_name: null,
    };
    // Verified id token enforces email_verified, so the credential proves the email.
    autoLinkToExistingUser = true;
  } else if (data.provider === 'google') {
    let verified;
    try {
      if (data.serverAuthCode) {
        const { GOOGLE_CLIENT_ID } = await import('@kilocode/web-shared/lib/config.server');
        if (!data.googleClientId || data.googleClientId !== GOOGLE_CLIENT_ID) {
          return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
        }
        verified = await exchangeNativeGoogleAuthCode(data.serverAuthCode);
      } else if (data.idToken) {
        // ponytail: remove legacy idToken-only path after all shipped clients send
        // serverAuthCode and the legacy counter has drained.
        captureMessage('native_google_idtoken_legacy_count: 1');
        verified = await verifyNativeGoogleIdToken(data.idToken);
      } else {
        return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
      }
    } catch (error) {
      if (error instanceof NonceStoreUnavailableError) {
        return NextResponse.json({ error: 'NONCE_STORE_UNAVAILABLE' }, { status: 503 });
      }
      if (!isInvalidNativeTokenError(error)) {
        throw error;
      }
      return NextResponse.json({ error: 'INVALID_TOKEN' }, { status: 401 });
    }

    // The presented address until an account is resolved.
    attempt.email = verified.email;
    const eligibility = await checkDomainSignInEligibility(verified.email);
    if (!eligibility.ok) {
      return eligibilityResponse(eligibility);
    }
    const existingAccountResponse = await checkExistingProviderAccount(
      'google',
      verified.sub,
      attempt
    );
    if (existingAccountResponse) {
      return existingAccountResponse;
    }

    args = {
      google_user_email: verified.email,
      google_user_name: verified.name || '',
      google_user_image_url: verified.picture || '',
      hosted_domain: verified.hd ?? hosted_domain_specials.non_workspace_google_account,
      provider: 'google',
      provider_account_id: verified.sub,
      display_name: null,
    };
    // A verified id token proves the address only where Google is authoritative for it: a Gmail
    // address or a Workspace account (`hd`).
    autoLinkToExistingUser = googleEmailIsAuthoritative(
      getDeliveredEmailAddress(verified.email),
      !!verified.hd
    );
  } else {
    // Email sign-in code path: reserve → settle → commit.
    // The code is bound to the address it was delivered to, so the account is
    // resolved for that same address. An alias of another account's address is
    // a different address: it settles the alias, and the signup rules refuse it
    // when the normalized address is already taken.
    const existingUser = await findUserBySignInCodeEmail(data.email);
    attempt.userId = existingUser?.id ?? null;
    attempt.email = existingUser?.google_user_email ?? data.email;
    const email = existingUser?.google_user_email ?? getDeliveredEmailAddress(data.email);

    const reserveResult = await reserveSignInCode(data.email, data.code, data.challengeId);
    if (reserveResult === 'invalid') {
      return NextResponse.json({ error: 'INVALID_CODE' }, { status: 401 });
    }
    if (reserveResult === 'too_many_attempts') {
      return NextResponse.json({ error: 'TOO_MANY_ATTEMPTS' }, { status: 429 });
    }
    if (reserveResult === 'in_progress') {
      return NextResponse.json({ error: 'CODE_IN_PROGRESS' }, { status: 425 });
    }

    let phase: 'reserved' | 'release' | 'committed' = 'reserved';
    // Session-bound credentials prepared for this request. They are minted
    // before the code is finalized, so a request that ends without delivering
    // them must revoke what it created.
    let preparedSessionId: string | undefined;
    let preparedCredentials: { token: string; refreshToken: string; expiresIn: number } | undefined;

    try {
      const eligibility = await checkDomainSignInEligibility(email);
      if (!eligibility.ok) {
        phase = 'release';
        return eligibilityResponse(eligibility);
      }

      const emailDomain = email.split('@')[1];
      args = {
        google_user_email: email,
        google_user_name: email.split('@')[0],
        google_user_image_url: '',
        hosted_domain: emailDomain || hosted_domain_specials.email,
        provider: 'email',
        provider_account_id: email,
        display_name: null,
      };
      autoLinkToExistingUser = true;

      // ── Step 4: User settlement ──────────────────────────────────────
      const result = await createOrUpdateUser(
        args,
        undefined,
        autoLinkToExistingUser,
        request.headers,
        undefined,
        undefined,
        true,
        verifyNewAccountAdmission
      );
      if (result.success) {
        attempt.userId = result.user.id;
        attempt.email = result.user.google_user_email;
      }
      if (!result.success) {
        phase = 'release';
        return settlementFailureResponse(result, args);
      }

      if (isBlockedAccount(result.user)) {
        phase = 'release';
        return NextResponse.json({ error: 'BLOCKED' }, { status: 403 });
      }

      const resolvedEligibility = await checkDomainSignInEligibility(result.user.google_user_email);
      if (!resolvedEligibility.ok) {
        phase = 'release';
        return eligibilityResponse(resolvedEligibility);
      }

      // ── Step 4.5: Key ownership check BEFORE code commit ─────────────
      // For assertion (existing key) and attestation (keyId already bound to
      // another user): refuse without consuming the code so a legitimate retry
      // remains possible.
      if (
        admissionVerification.existingKeyUserId &&
        admissionVerification.existingKeyUserId !== result.user.id
      ) {
        captureMessage('native_attested_key_ownership_mismatch');
        countAdmissionCondition('native_admission_refused');
        phase = 'release';
        return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
      }

      // ── Step 4.6: Account rate limit BEFORE code commit ───────────────
      // A refusal releases the reservation, so the code stays usable once the
      // caller is under the rate limit again.
      const rateLimited = await userRateLimitResponse(request, result.user.id);
      if (rateLimited) {
        phase = 'release';
        return rateLimited;
      }

      // ── Step 5: Persist attested key after settlement ─────────────────
      // Must run BEFORE code commit so a key collision does not burn the
      // sign-in code without issuing a credential.
      if (data.supportsRefresh) {
        // Bind key persistence and session creation in one transaction.
        try {
          const combined = await createDeviceSessionWithAttestedKey({
            userAgent: request.headers.get('user-agent') ?? undefined,
            user: result.user,
            verification: admissionVerification,
          });
          preparedSessionId = combined.sessionId;
          preparedCredentials = {
            token: combined.token,
            refreshToken: combined.refreshToken,
            expiresIn: combined.expiresIn,
          };
        } catch (err) {
          if (err instanceof KeyCollisionError) {
            reportAttestedKeyCollision();
            phase = 'release';
            return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
          }
          // Bookkeeping failure — log and fall through to a plain session.
          captureMessage('native_attested_key_persist_failed_after_settlement');
        }
      } else {
        try {
          await persistAttestedKey(result.user.id, admissionVerification);
        } catch (err) {
          if (err instanceof KeyCollisionError) {
            reportAttestedKeyCollision();
            phase = 'release';
            return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
          }
          captureMessage('native_attested_key_persist_failed_after_settlement');
        }
      }

      // ── Step 5.5: Resolve the device session and credential pair ───────
      // Prepare session-bound credentials before finalizing the sign-in code.
      preparedSessionId ??= await createDeviceSession({
        userId: result.user.id,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });

      if (data.supportsRefresh && !preparedCredentials) {
        preparedCredentials = await issueSessionCredentials(result.user, preparedSessionId);
      }

      // ── Step 6: Consume the sign-in code AFTER key and session persistence ─
      // The code is only committed once all pre-credential gates pass, so
      // a refusal never burns a code without issuing a credential.
      const committed = await commitSignInCode(data.email, data.code, data.challengeId);
      if (!committed) {
        const consumed = await consumeSignInCode(data.email, data.code, data.challengeId);
        if (!consumed) {
          await revokeAbandonedSession(preparedSessionId);
          return NextResponse.json({ error: 'INVALID_CODE' }, { status: 401 });
        }
        captureMessage('native_token_code_reservation_lapsed');
      }
      phase = 'committed';

      // Emit deferred sign-in analytics after all gates pass.
      if (result.deferredSignInEvent) {
        posthogClient.capture(result.deferredSignInEvent);
      }
      const pendingLink = await resolvePendingLinkForUser(data.pendingLinkToken, result.user.id);
      await checkNativeSignIn(request, result.user, 'email', admissionVerification);

      if (preparedCredentials) {
        // The sign-in code is committed and the pair signed before this response exists.
        const response = NextResponse.json(
          {
            token: preparedCredentials.token,
            refreshToken: preparedCredentials.refreshToken,
            expiresIn: preparedCredentials.expiresIn,
            created: result.isNew,
            ...(pendingLink ? { pendingLink } : {}),
          },
          { status: 200 }
        );
        const record = credentialIssuanceRecorder();
        if (record) {
          await record({ route: 'native_token', returnedRefresh: true });
        }
        return response;
      }

      return await legacyTokenResponse({
        user: result.user,
        deviceSessionId: preparedSessionId,
        created: result.isNew,
        ...(pendingLink ? { pendingLink } : {}),
      });
    } catch (error) {
      // Nothing was delivered, so nothing minted for this request stays usable.
      await revokeAbandonedSession(preparedSessionId);
      phase = 'release';
      throw error;
    } finally {
      if (phase === 'release') {
        try {
          await releaseSignInCode(data.email, data.code, data.challengeId);
        } catch {
          captureMessage('native_token_reservation_release_failed');
        }
      }
    }
  }

  // Apple/Google path.

  // ── Step 4: User settlement ──────────────────────────────────────────────
  const result = await createOrUpdateUser(
    args,
    undefined,
    autoLinkToExistingUser,
    request.headers,
    undefined,
    undefined,
    true,
    verifyNewAccountAdmission
  );
  if (result.success) {
    attempt.userId = result.user.id;
    attempt.email = result.user.google_user_email;
  }
  if (!result.success) {
    return settlementFailureResponse(result, args);
  }

  if (isBlockedAccount(result.user)) {
    return NextResponse.json({ error: 'BLOCKED' }, { status: 403 });
  }

  // ── Step 5: Final eligibility check BEFORE persisting credentials ────────
  // The resolved account email can differ from the ID-token email (provider
  // account linking). Refuse before a device session, refresh token, or
  // attested key is persisted so an ineligible account leaves no credentials.
  const resolvedEligibility = await checkDomainSignInEligibility(result.user.google_user_email);
  if (!resolvedEligibility.ok) {
    return eligibilityResponse(resolvedEligibility);
  }

  // ── Step 6: Persist attested key after settlement ────────────────────────
  let sessionId: string | undefined;
  let refreshCredentials: { token: string; refreshToken: string; expiresIn: number } | undefined;

  // Cross-user ownership: a key bound to another account cannot sign this one
  // in. Refuse before any credential is issued.
  if (
    admissionVerification.existingKeyUserId &&
    admissionVerification.existingKeyUserId !== result.user.id
  ) {
    captureMessage('native_attested_key_ownership_mismatch');
    countAdmissionCondition('native_admission_refused');
    return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
  }

  const rateLimited = await userRateLimitResponse(request, result.user.id);
  if (rateLimited) {
    return rateLimited;
  }

  try {
    if (data.supportsRefresh) {
      // Bind key persistence and session creation in one transaction.
      try {
        const combined = await createDeviceSessionWithAttestedKey({
          userAgent: request.headers.get('user-agent') ?? undefined,
          user: result.user,
          verification: admissionVerification,
        });
        sessionId = combined.sessionId;
        refreshCredentials = {
          token: combined.token,
          refreshToken: combined.refreshToken,
          expiresIn: combined.expiresIn,
        };
      } catch (err) {
        if (err instanceof KeyCollisionError) {
          reportAttestedKeyCollision();
          return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
        }
        captureMessage('native_attested_key_persist_failed_after_settlement');
      }
    } else {
      try {
        await persistAttestedKey(result.user.id, admissionVerification);
      } catch (err) {
        if (err instanceof KeyCollisionError) {
          reportAttestedKeyCollision();
          return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
        }
        captureMessage('native_attested_key_persist_failed_after_settlement');
      }
    }

    // Emit deferred sign-in analytics after all gates pass.
    if (result.deferredSignInEvent) {
      posthogClient.capture(result.deferredSignInEvent);
    }
    const pendingLink = await resolvePendingLinkForUser(data.pendingLinkToken, result.user.id);

    if (refreshCredentials) {
      await checkNativeSignIn(request, result.user, data.provider, admissionVerification);
      // The attested session and its signed pair are committed before this response exists.
      const response = NextResponse.json(
        {
          token: refreshCredentials.token,
          refreshToken: refreshCredentials.refreshToken,
          expiresIn: refreshCredentials.expiresIn,
          created: result.isNew,
          ...(pendingLink ? { pendingLink } : {}),
        },
        { status: 200 }
      );
      const record = credentialIssuanceRecorder();
      if (record) {
        await record({ route: 'native_token', returnedRefresh: true });
      }
      return response;
    }

    if (data.supportsRefresh) {
      const credentials = await createDeviceSessionWithCredentials({
        userId: result.user.id,
        userAgent: request.headers.get('user-agent') ?? undefined,
        user: result.user,
      });
      sessionId = credentials.sessionId;
      await checkNativeSignIn(request, result.user, data.provider, admissionVerification);
      // The device session and its signed pair are committed before this response exists.
      const response = NextResponse.json(
        {
          token: credentials.token,
          refreshToken: credentials.refreshToken,
          expiresIn: credentials.expiresIn,
          created: result.isNew,
          ...(pendingLink ? { pendingLink } : {}),
        },
        { status: 200 }
      );
      const record = credentialIssuanceRecorder();
      if (record) {
        await record({ route: 'native_token', returnedRefresh: true });
      }
      return response;
    }

    sessionId ??= await createDeviceSession({
      userId: result.user.id,
      userAgent: request.headers.get('user-agent') ?? undefined,
    });
    await checkNativeSignIn(request, result.user, data.provider, admissionVerification);
    return await legacyTokenResponse({
      user: result.user,
      deviceSessionId: sessionId,
      created: result.isNew,
      ...(pendingLink ? { pendingLink } : {}),
    });
  } catch (error) {
    await revokeAbandonedSession(sessionId);
    throw error;
  }
}

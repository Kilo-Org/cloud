import { legacyCredentialIssuanceRefusal } from '@/lib/auth/legacy-credential-issuance';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import {
  verifyNativeAppleIdToken,
  verifyNativeGoogleIdToken,
  exchangeNativeGoogleAuthCode,
  NativeIdTokenError,
  NonceStoreUnavailableError,
  type VerifiedGoogleIdToken,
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
import { consumeSignInTicket, readSignInTicketWithUserAndSsoAuthority } from '@/lib/auth/passkey';
import {
  createOrUpdateUser,
  findUserByEmail,
  findUserBySignInCodeEmail,
  SsoRequiredDomainError,
  type CreateOrUpdateUserArgs,
  type CreateOrUpdateUserResult,
} from '@/lib/user';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, user_auth_provider } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { googleEmailIsAuthoritative } from '@kilocode/uts-contracts';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type { User } from '@kilocode/db/schema';
import {
  checkDomainSignInEligibility,
  type DomainSignInEligibility,
} from '@/lib/auth/email-signin-eligibility';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  countAdmissionCondition,
  reportAttestedKeyCollision,
  persistAttestedKey,
  KeyCollisionError,
  type AdmissionPayload,
  type VerifyAdmissionOk,
} from '@/lib/auth/native-admission';
import {
  parseNativeAdmissionOrRefuse,
  verifyAdmissionPayloadOrRefuse,
} from '@/lib/auth/native-admission-gate';
import {
  startNativeTokenTelemetry,
  type NativeTokenTelemetry,
} from '@/lib/auth/native-admission-telemetry';
import {
  createDeviceSession,
  createDeviceSessionWithAttestedKey,
  createDeviceSessionWithCredentials,
  DeviceSessionOwnerUnavailableError,
  revokeDeviceSession,
  type DeviceSessionClaim,
} from '@/lib/auth/device-sessions';
import {
  checkNativeTokenUserRateLimit,
  isNativeTokenAddressRateLimited,
} from '@/lib/auth/native-token-rate-limit';
import { firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  createPendingLinkForDifferentOAuth,
  getPendingLinkMethods,
  resolvePendingLinkForUser,
} from '@/lib/auth/pending-link';
import { captureException, captureMessage } from '@sentry/nextjs';
import { redactSecretValues } from '@kilocode/web-shared/lib/observability/sentry-secret-patterns';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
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

type SettledSignIn = Extract<CreateOrUpdateUserResult, { success: true }>;

/** The device session a sign-in delivers, with its refresh pair when the client takes one. */
type NativeSignInSession = {
  sessionId: string;
  credentials?: { token: string; refreshToken: string; expiresIn: number };
};

/** A step that either produced its value or settled the response. */
type StepResult<T> = { ok: true; value: T } | { ok: false; response: Response };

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

function eligibilityResponse(eligibility: Exclude<DomainSignInEligibility, { ok: true }>) {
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

function admissionRequiredResponse() {
  return NextResponse.json({ error: 'ADMISSION_REQUIRED' }, { status: 403 });
}

async function verifyTokenAdmission(
  payload: AdmissionPayload,
  telemetry: NativeTokenTelemetry
): Promise<StepResult<VerifyAdmissionOk>> {
  const admission = await verifyAdmissionPayloadOrRefuse(payload, {
    telemetry,
    recovery: true,
    budgetTier: 'verified',
  });
  return admission.ok
    ? { ok: true, value: admission.verification }
    : { ok: false, response: admission.response };
}

function startNativeSigningSecret(): Promise<string> {
  const signingSecret = readNextAuthSecret();
  // Refusals do not need a signer. Only credential issuance awaits the
  // original promise and receives its failure.
  void signingSecret.catch(() => undefined);
  return signingSecret;
}

/**
 * A refused user settlement. An unavailable signup is retryable (503); a step-up names the
 * sign-in methods that can finish the signup. An eligible DIFFERENT-OAUTH answers the pending
 * link the app finishes, built from the row just created.
 */
async function settlementFailureResponse(
  failure: Extract<CreateOrUpdateUserResult, { success: false }>,
  args: CreateOrUpdateUserArgs
) {
  if (failure.error === 'DIFFERENT-OAUTH') {
    const created = await createPendingLinkForDifferentOAuth(args, failure);
    if (created) {
      const row = created.pendingLink;
      return NextResponse.json(
        {
          error: failure.error,
          pendingLink: {
            token: created.secret,
            provider: row.provider,
            email: row.email,
            methods: await getPendingLinkMethods(row.kilo_user_id, row.provider),
            emailCode: row.email_code_allowed,
            expiresAt: new Date(row.expires_at).toISOString(),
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
  // A limited account answers 429; a limiter that cannot answer answers a
  // retryable 503, never an unbounded issuance.
  return (
    firewallRateLimitRefusal(await checkNativeTokenUserRateLimit(request, kiloUserId)) ?? undefined
  );
}

/**
 * Verifies an Apple or Google credential. A bad or expired token is a 401 and
 * an unwritable nonce record a 503; any other failure is a server fault and
 * propagates as a 500.
 */
async function verifyProviderToken<T>(verify: () => Promise<T | Response>): Promise<StepResult<T>> {
  try {
    const verified = await verify();
    return verified instanceof Response
      ? { ok: false, response: verified }
      : { ok: true, value: verified };
  } catch (error) {
    if (error instanceof NonceStoreUnavailableError) {
      return {
        ok: false,
        response: NextResponse.json({ error: 'NONCE_STORE_UNAVAILABLE' }, { status: 503 }),
      };
    }
    if (!isInvalidNativeTokenError(error)) {
      throw error;
    }
    return { ok: false, response: NextResponse.json({ error: 'INVALID_TOKEN' }, { status: 401 }) };
  }
}

/**
 * Refuses a provider identity whose address, or whose linked account, is
 * blocked or not eligible. The presented address is the attempt's subject
 * until an account is resolved; the linked account then becomes it, so a
 * refusal row carries that account and its email.
 */
async function checkProviderIdentity(
  provider: 'apple' | 'google',
  verified: { sub: string; email: string },
  attempt: AuthAuditAttempt,
  { autoLinkToExistingUser }: { autoLinkToExistingUser: boolean }
): Promise<Response | undefined> {
  attempt.email = verified.email;
  // The domain eligibility and the linked-account lookup are independent
  // reads, so they run in parallel. The provider row and its user load in one
  // LEFT JOIN (a provider row whose user is gone joins to no user). Outcomes
  // are evaluated in the original precedence: eligibility refusal or fault
  // first, then the linked lookup, its missing-user fault, and the block.
  const linkedAccount = db
    .select({
      kiloUserId: user_auth_provider.kilo_user_id,
      user: {
        id: kilocode_users.id,
        google_user_email: kilocode_users.google_user_email,
        blocked_at: kilocode_users.blocked_at,
        blocked_reason: kilocode_users.blocked_reason,
      },
    })
    .from(user_auth_provider)
    .leftJoin(kilocode_users, eq(kilocode_users.id, user_auth_provider.kilo_user_id))
    .where(
      and(
        eq(user_auth_provider.provider, provider),
        eq(user_auth_provider.provider_account_id, verified.sub)
      )
    )
    .limit(1);
  const [eligibilityResult, linkedResult] = await Promise.allSettled([
    checkDomainSignInEligibility(verified.email),
    linkedAccount,
  ] as const);

  if (eligibilityResult.status === 'rejected') {
    throw eligibilityResult.reason;
  }
  if (!eligibilityResult.value.ok) {
    return eligibilityResponse(eligibilityResult.value);
  }
  if (linkedResult.status === 'rejected') {
    throw linkedResult.reason;
  }
  const presented = verified.email.toLowerCase();
  const checkResolvedAccount = async (
    user: Pick<User, 'id' | 'google_user_email' | 'blocked_at' | 'blocked_reason'>
  ): Promise<Response | undefined> => {
    attempt.userId = user.id;
    attempt.email = user.google_user_email;
    if (isBlockedAccount(user)) {
      return NextResponse.json({ error: 'BLOCKED' }, { status: 403 });
    }
    const primary = user.google_user_email.toLowerCase();
    if (primary !== presented) {
      const accountEligibility = await checkDomainSignInEligibility(user.google_user_email, {
        knownExistingUser: { google_user_email: user.google_user_email },
      });
      if (!accountEligibility.ok) {
        return eligibilityResponse(accountEligibility);
      }
    }
    return undefined;
  };

  const linked = linkedResult.value[0];
  if (!linked) {
    if (!autoLinkToExistingUser) return undefined;
    const emailUser = await findUserByEmail(verified.email);
    return emailUser ? checkResolvedAccount(emailUser) : undefined;
  }
  const user = linked.user;
  if (!user) {
    throw new Error(`Auth provider references missing user ${linked.kiloUserId}`);
  }
  return checkResolvedAccount(user);
}

/**
 * Settles a verified identity into an account and applies every gate that
 * must pass before a credential is persisted: the settlement itself, the
 * account block, the resolved account's eligibility (it can differ from the
 * presented address through provider account linking), attested-key
 * ownership, and the account rate limit.
 */
async function settleNativeSignIn(params: {
  request: Request;
  args: CreateOrUpdateUserArgs;
  autoLinkToExistingUser: boolean;
  admission: VerifyAdmissionOk;
  attempt: AuthAuditAttempt;
  /** Account whose rate-limit allowance was already checked before admission. */
  rateLimitAlreadyCheckedUserId?: string;
}): Promise<StepResult<SettledSignIn>> {
  const { request, admission, attempt } = params;
  let result: CreateOrUpdateUserResult;
  try {
    result = await createOrUpdateUser(
      params.args,
      undefined,
      params.autoLinkToExistingUser,
      request.headers,
      undefined,
      undefined,
      true,
      // A proof bound to a key that already belongs to an account cannot create
      // a second one. Checked before settlement so a collision never leaves a
      // user row or a Stripe customer behind.
      () => Promise.resolve(!admission.existingKeyUserId),
      // Rechecked inside the settlement transaction: a domain that became
      // SSO-required after the pre-settlement eligibility check refuses there.
      { forbidSsoRequiredDomain: true }
    );
  } catch (error) {
    if (!(error instanceof SsoRequiredDomainError)) throw error;
    const eligibility = await checkDomainSignInEligibility(params.args.google_user_email);
    return {
      ok: false,
      response: eligibility.ok
        ? NextResponse.json({ error: 'SSO_ERROR' }, { status: 403 })
        : eligibilityResponse(eligibility),
    };
  }
  if (!result.success) {
    return { ok: false, response: await settlementFailureResponse(result, params.args) };
  }
  attempt.userId = result.user.id;
  attempt.email = result.user.google_user_email;

  if (isBlockedAccount(result.user)) {
    return { ok: false, response: NextResponse.json({ error: 'BLOCKED' }, { status: 403 }) };
  }

  // Always re-check the resolved account against live DB state after settlement:
  // its domain can become mandatory SSO between the pre-settlement check and
  // the write, and settlement can resolve a different address than presented.
  const email = result.user.google_user_email;
  const resolvedEligibility = await checkDomainSignInEligibility(email, {
    knownExistingUser: { google_user_email: email },
    ...(result.verifiedSsoAuthority !== undefined
      ? { preloadedSsoAuthority: result.verifiedSsoAuthority }
      : {}),
  });
  if (!resolvedEligibility.ok) {
    return { ok: false, response: eligibilityResponse(resolvedEligibility) };
  }

  // A key bound to another account cannot sign this one in. Refused before
  // any credential is issued and, on the email path, before the code commits,
  // so a legitimate retry remains possible.
  if (admission.existingKeyUserId && admission.existingKeyUserId !== result.user.id) {
    captureMessage('native_attested_key_ownership_mismatch');
    countAdmissionCondition('native_admission_refused');
    return { ok: false, response: admissionRequiredResponse() };
  }

  if (params.rateLimitAlreadyCheckedUserId !== result.user.id) {
    const rateLimited = await userRateLimitResponse(request, result.user.id);
    if (rateLimited) {
      return { ok: false, response: rateLimited };
    }
  }
  return { ok: true, value: result };
}

const MAX_SANITIZED_ERROR_MESSAGE_LENGTH = 512;
const MAX_SANITIZED_ERROR_STACK_LENGTH = 4096;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

function safeErrorProperty(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return undefined;
  }
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function sanitizePersistenceErrorMessage(raw: string): string {
  // Bound the input before running the database diagnostic rewrites.
  let message = raw.slice(0, MAX_SANITIZED_ERROR_MESSAGE_LENGTH * 4);
  if (/^Failed query:/i.test(message)) {
    message = message.replace(/\s+params:[\s\S]*$/i, '');
  } else {
    message = message.replace(/\nparams:[\s\S]*$/i, '');
  }
  // Postgres unique-violation detail names bound key values, and invalid-input
  // errors quote the input value that failed the cast.
  message = message.replace(/\bKey\s*\([^)]*\)\s*=\s*\([^)]*\)/gi, 'Key ([redacted])=([redacted])');
  message = message.replace(/(:\s*)"[^"]*"/g, '$1"[redacted]"');
  return redactSecretValues(message, MAX_SANITIZED_ERROR_MESSAGE_LENGTH);
}

/**
 * Normalizes any thrown value into a bounded, sanitized Error plus the fields
 * the structured log record carries. A persistence error can embed bound
 * query parameters, keys, emails, or credentials in its message, detail, and
 * stack header, so only sanitized copies may leave this function.
 */
function sanitizeAttestedKeyPersistenceError(error: unknown): {
  error: Error;
  errorName: string;
  errorMessage: string;
  errorCode?: string;
} {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current === null || current === undefined || seen.has(current)) {
      break;
    }
    seen.add(current);
    chain.push(current);
    const cause = safeErrorProperty(current, 'cause');
    if (cause === undefined || cause === null) {
      break;
    }
    current = cause;
  }
  const root = chain.length > 0 ? chain[chain.length - 1] : error;

  const rawMessage =
    nonEmptyString(safeErrorProperty(root, 'message')) ??
    (typeof error === 'string' ? nonEmptyString(error) : undefined) ??
    nonEmptyString(safeErrorProperty(error, 'message')) ??
    (typeof root === 'string' ? nonEmptyString(root) : undefined) ??
    'Unknown error';
  const rawName =
    nonEmptyString(safeErrorProperty(error, 'name')) ??
    nonEmptyString(safeErrorProperty(root, 'name')) ??
    'Error';

  const errorName = redactSecretValues(rawName, 128);
  const errorMessage = sanitizePersistenceErrorMessage(rawMessage);

  let errorCode: string | undefined;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const rawCode = safeErrorProperty(chain[index], 'code');
    const code =
      typeof rawCode === 'string'
        ? rawCode
        : typeof rawCode === 'number'
          ? String(rawCode)
          : undefined;
    if (code !== undefined && ERROR_CODE_PATTERN.test(code)) {
      errorCode = code;
      break;
    }
  }

  const rawStack =
    nonEmptyString(safeErrorProperty(error, 'stack')) ??
    nonEmptyString(safeErrorProperty(root, 'stack'));
  const sanitized = new Error(errorMessage);
  sanitized.name = errorName;
  if (rawStack !== undefined) {
    const framesAt = rawStack.search(/\n\s*at /);
    const frames = framesAt === -1 ? '' : rawStack.slice(framesAt);
    sanitized.stack = redactSecretValues(
      `${errorName}: ${errorMessage}${frames}`,
      MAX_SANITIZED_ERROR_STACK_LENGTH
    );
  }
  return {
    error: sanitized,
    errorName,
    errorMessage,
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

function recordAttestedKeyPersistenceFailure(params: {
  error: unknown;
  platform: string;
  supportsRefresh: boolean;
}): void {
  const details = sanitizeAttestedKeyPersistenceError(params.error);
  captureException(details.error, {
    tags: {
      operation: 'native_attested_key_persist',
      platform: params.platform,
      supportsRefresh: params.supportsRefresh ? 'true' : 'false',
      ...(details.errorCode !== undefined ? { errorCode: details.errorCode } : {}),
    },
  });
  warnExceptInTest(
    JSON.stringify({
      event: 'native_attested_key_persist_failed_after_settlement',
      platform: params.platform,
      supportsRefresh: params.supportsRefresh,
      errorName: details.errorName,
      errorMessage: details.errorMessage,
      ...(details.errorCode !== undefined ? { errorCode: details.errorCode } : {}),
    })
  );
}

/**
 * Binds the verified attested key to the settled account and creates the
 * device session the sign-in delivers: with a refresh pair when the client
 * takes one, otherwise a bare session for the 30-day key. The key, the session
 * and its pair commit in one transaction. A key that belongs to another
 * account refuses the sign-in; any other key persistence failure is
 * bookkeeping, so the session is created without the key binding, its pair
 * still minted in the session's own transaction.
 */
async function createNativeSignInSession(params: {
  request: Request;
  user: User;
  admission: VerifyAdmissionOk;
  supportsRefresh: boolean | undefined;
  signingSecret: Promise<string>;
}): Promise<StepResult<NativeSignInSession>> {
  const { user, admission, supportsRefresh, signingSecret } = params;
  const userAgent = params.request.headers.get('user-agent') ?? undefined;
  try {
    if (supportsRefresh) {
      const { sessionId, ...credentials } = await createDeviceSessionWithAttestedKey({
        userAgent,
        user,
        verification: admission,
        signingSecret,
      });
      return { ok: true, value: { sessionId, credentials } };
    }
    await persistAttestedKey(user.id, admission);
  } catch (error) {
    if (error instanceof KeyCollisionError) {
      reportAttestedKeyCollision();
      return { ok: false, response: admissionRequiredResponse() };
    }
    // The owner went missing/blocked/pepper-rotated mid-sign-in: refuse
    // cleanly instead of falling through to a plainer path that would mint
    // for the same unavailable owner.
    if (error instanceof DeviceSessionOwnerUnavailableError) {
      return { ok: false, response: NextResponse.json({ error: 'BLOCKED' }, { status: 403 }) };
    }
    captureMessage('native_attested_key_persist_failed_after_settlement');
    recordAttestedKeyPersistenceFailure({
      error,
      platform: admission.platform,
      supportsRefresh: Boolean(supportsRefresh),
    });
  }
  try {
    if (supportsRefresh) {
      const { sessionId, ...credentials } = await createDeviceSessionWithCredentials({
        userId: user.id,
        userAgent,
        user,
        signingSecret,
      });
      return { ok: true, value: { sessionId, credentials } };
    }
    const bareSessionId = await createDeviceSession({
      userId: user.id,
      userAgent,
      // The bare-session path mints for the settled snapshot only: a pepper
      // rotation (recovery/block) since settlement refuses under the owner lock.
      expectedPeppers: {
        webSessionPepper: user.web_session_pepper,
        apiTokenPepper: user.api_token_pepper,
      },
    });
    return { ok: true, value: { sessionId: bareSessionId } };
  } catch (error) {
    if (error instanceof DeviceSessionOwnerUnavailableError) {
      return { ok: false, response: NextResponse.json({ error: 'BLOCKED' }, { status: 403 }) };
    }
    throw error;
  }
}

/**
 * Delivers the credentials of a settled sign-in whose device session is
 * committed. Only the email path proves the mailbox for a pending link. The
 * new-sign-in check runs for a response that delivers credentials. A throw
 * leaves the session to the caller to revoke.
 */
async function deliverNativeSignIn(params: {
  request: Request;
  user: User;
  method: string;
  admission: VerifyAdmissionOk;
  session: NativeSignInSession;
  created: boolean;
  pendingLinkToken: string | undefined;
  deferredSignInEvent?: SettledSignIn['deferredSignInEvent'];
  signingSecret: Promise<string>;
}): Promise<Response> {
  const { request, user, session, created } = params;
  // Emit deferred sign-in analytics after all gates pass.
  if (params.deferredSignInEvent) {
    posthogClient.capture(params.deferredSignInEvent);
  }
  const pendingLink =
    params.method === 'email'
      ? await resolvePendingLinkForUser(params.pendingLinkToken, user.id)
      : undefined;
  // Checks a sign-in whose credentials this response delivers for a new device
  // on a new network. The check runs after the response and never fails it.
  await scheduleNewSignInCheck({
    user,
    method: params.method,
    device: nativeSignInDevice(params.admission),
    headers: request.headers,
  });

  if (!session.credentials) {
    // The response shape stays the same, and the 30-day credential carries the
    // device session resolved above.
    captureMessage('native_token_legacy_long_lived_count: 1');
    const token = await generateApiToken(
      user,
      { deviceSessionId: session.sessionId },
      { expiresIn: TOKEN_EXPIRY.thirtyDays, secret: await params.signingSecret }
    );
    return NextResponse.json(
      { token, created, ...(pendingLink ? { pendingLink } : {}) },
      { status: 200 }
    );
  }

  return NextResponse.json(
    {
      token: session.credentials.token,
      refreshToken: session.credentials.refreshToken,
      expiresIn: session.credentials.expiresIn,
      created,
      ...(pendingLink ? { pendingLink } : {}),
    },
    { status: 200 }
  );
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

type NativeTokenRequest = z.infer<typeof requestSchema>;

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

  // ── Step 0: Client-address rate limit ────────────────────────────────────
  // Counted before the body is read and before the admission gate so one
  // address cannot spend the parsing or the provider calls that admission and
  // identity verification make. Only a rule that answered may let the exchange
  // through: a rule that is not configured refuses here, before any of that
  // work, and is reported.
  if (await isNativeTokenAddressRateLimited(request)) {
    telemetry.addressRateLimited();
    return NextResponse.json({ error: 'RATE_LIMITED' }, { status: 429 });
  }

  // A body that did not parse is a transport error; a body that parsed but did
  // not match the schema is a request error. They stay separate so neither is
  // reported as an admission stage. The read is bounded: an admission proof
  // plus an identity token stays well inside 64 KiB.
  let body: unknown;
  try {
    body = await readBoundedJson(request, 64 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    telemetry.requestRejected('invalid_request');
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
  const parsed = body !== undefined;
  const validation = requestSchema.safeParse(body);

  if (!validation.success) {
    telemetry.requestRejected(parsed ? 'invalid_request' : 'invalid_json');
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const data = validation.data;
  attempt.method = data.provider;

  // ── Steps 1-2: Admission shape gate ──────────────────────────────────────
  // The raw body carries the proof: the passkey variant of the schema does not
  // declare it, yet every request must present one. Shape validation is
  // in-memory and runs before any credential is read or provider/OTP/ticket
  // state is touched. The expensive verification is ordered per platform by
  // each provider path: iOS verifies App Attest before provider identity, while
  // Android verifies the primary identity before charging Play Integrity.
  const parsedAdmission = parseNativeAdmissionOrRefuse(body, { telemetry });
  if (parsedAdmission.kind === 'refused') {
    return parsedAdmission.response;
  }
  const admissionPayload = parsedAdmission.payload;

  // ── Step 3: Provider identity verification ───────────────────────────────
  switch (data.provider) {
    case 'passkey':
      return passkeySignIn(request, data, admissionPayload, telemetry, attempt);
    case 'email':
      return emailCodeSignIn(request, data, admissionPayload, telemetry, attempt);
    case 'apple':
    case 'google':
      return providerSignIn(request, data, admissionPayload, telemetry, attempt);
  }
}

/**
 * The ticket is the identity proof: it was minted only after a WebAuthn
 * assertion verified against a server-stored challenge. It is read here and
 * redeemed only once this request is going to succeed, so a refusal or a
 * provider fault below leaves the client's only proof usable.
 */
async function passkeySignIn(
  request: Request,
  data: Extract<NativeTokenRequest, { provider: 'passkey' }>,
  admissionPayload: AdmissionPayload,
  telemetry: NativeTokenTelemetry,
  attempt: AuthAuditAttempt
): Promise<Response> {
  let admission: VerifyAdmissionOk | undefined;
  let signingSecret: Promise<string> | undefined;
  const rejectIdentity = (response: Response) => {
    if (!admission && response.status >= 400 && response.status < 500) {
      telemetry.requestRejected('identity_rejected');
    }
    return response;
  };
  const checkKeyOwnership = (verified: VerifyAdmissionOk, userId: string): Response | undefined => {
    if (verified.existingKeyUserId && verified.existingKeyUserId !== userId) {
      captureMessage('native_attested_key_ownership_mismatch');
      countAdmissionCondition('native_admission_refused');
      return admissionRequiredResponse();
    }
    return undefined;
  };

  // iOS verifies its local App Attest proof before reading identity state so
  // an unknown-key recovery is answered without burning provider/OTP/ticket
  // state. Android verifies the primary credential first so a junk proof cannot
  // spend a Play Integrity decode.
  if (admissionPayload.platform === 'ios') {
    const verified = await verifyTokenAdmission(admissionPayload, telemetry);
    if (!verified.ok) return verified.response;
    admission = verified.value;
    signingSecret = startNativeSigningSecret();
  }

  const resolved = await readSignInTicketWithUserAndSsoAuthority(data.ticket);
  if (!resolved) {
    return rejectIdentity(NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 }));
  }

  const { ticket, user, ssoAuthority } = resolved;
  attempt.userId = ticket.kilo_user_id;
  attempt.email = user?.google_user_email ?? null;
  if (!user) {
    return rejectIdentity(NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 }));
  }
  if (admission) {
    const ownershipRefusal = checkKeyOwnership(admission, user.id);
    if (ownershipRefusal) return ownershipRefusal;
  }

  if (isBlockedAccount(user)) {
    return rejectIdentity(NextResponse.json({ error: 'BLOCKED' }, { status: 403 }));
  }

  // Same forced-SSO and blacklist gate every other native provider passes.
  const eligibility = await checkDomainSignInEligibility(user.google_user_email, {
    knownExistingUser: { google_user_email: user.google_user_email },
    ...(ssoAuthority !== undefined ? { preloadedSsoAuthority: ssoAuthority } : {}),
  });
  if (!eligibility.ok) {
    return rejectIdentity(eligibilityResponse(eligibility));
  }

  const rateLimited = await userRateLimitResponse(request, user.id);
  if (rateLimited) {
    return rejectIdentity(rateLimited);
  }

  let verifiedAdmission = admission;
  if (!verifiedAdmission) {
    const verified = await verifyTokenAdmission(admissionPayload, telemetry);
    if (!verified.ok) return verified.response;
    verifiedAdmission = verified.value;
    admission = verifiedAdmission;
    signingSecret = startNativeSigningSecret();
    const ownershipRefusal = checkKeyOwnership(verifiedAdmission, user.id);
    if (ownershipRefusal) return ownershipRefusal;
  }
  const secret = signingSecret ?? startNativeSigningSecret();

  // The redemption is the session's claim: it runs after the insert (and the
  // cap enforcement) inside the session's transaction, so a lost redemption
  // rolls the session back and resolves to null with nothing left to revoke —
  // the session-limit eviction rides the same rollback.
  const claim: DeviceSessionClaim = tx => consumeSignInTicket(data.ticket, tx);
  const userAgent = request.headers.get('user-agent') ?? undefined;
  let session: NativeSignInSession | undefined;
  if (data.supportsRefresh) {
    const created = await createDeviceSessionWithCredentials({
      userId: user.id,
      userAgent,
      user,
      claim,
      signingSecret: secret,
    });
    if (created) {
      const { sessionId, ...credentials } = created;
      session = { sessionId, credentials };
    }
  } else {
    const sessionId = await createDeviceSession({ userId: user.id, userAgent, claim });
    if (sessionId) session = { sessionId };
  }
  if (!session) {
    return NextResponse.json({ error: 'INVALID_TICKET' }, { status: 401 });
  }

  try {
    // `created` is always false: a passkey belongs to an existing user.
    return await deliverNativeSignIn({
      request,
      user,
      method: 'passkey',
      admission: verifiedAdmission,
      session,
      created: false,
      pendingLinkToken: data.pendingLinkToken,
      signingSecret: secret,
    });
  } catch (error) {
    await revokeAbandonedSession(session.sessionId);
    throw error;
  }
}

/**
 * Email sign-in code path: reserve → settle → commit. The code is committed
 * only once every pre-credential gate passed and the session is persisted, so
 * a refusal never burns a code without issuing a credential.
 */
async function emailCodeSignIn(
  request: Request,
  data: Extract<NativeTokenRequest, { provider: 'email' }>,
  admissionPayload: AdmissionPayload,
  telemetry: NativeTokenTelemetry,
  attempt: AuthAuditAttempt
): Promise<Response> {
  let admission: VerifyAdmissionOk | undefined;
  let signingSecret: Promise<string> | undefined;
  const rejectIdentity = (response: Response) => {
    if (!admission && response.status >= 400 && response.status < 500) {
      telemetry.requestRejected('identity_rejected');
    }
    return response;
  };

  // iOS verifies its local App Attest proof before reserving the code so an
  // unknown-key recovery leaves the code untouched. Android verifies the code
  // (and account eligibility) before charging Play Integrity, releasing any
  // reservation if admission refuses or faults.
  if (admissionPayload.platform === 'ios') {
    const verified = await verifyTokenAdmission(admissionPayload, telemetry);
    if (!verified.ok) return verified.response;
    admission = verified.value;
    signingSecret = startNativeSigningSecret();
  }

  // The code is bound to the address it was delivered to, so the account is
  // resolved for that same address. An alias of another account's address is
  // a different address: it settles the alias, and the signup rules refuse it
  // when the normalized address is already taken.
  attempt.email = data.email;
  const [reservation, lookup] = await Promise.allSettled([
    reserveSignInCode(data.email, data.code, data.challengeId),
    findUserBySignInCodeEmail(data.email),
  ]);
  if (reservation.status === 'rejected') throw reservation.reason;
  const reserveResult = reservation.value;
  const existingUser = lookup.status === 'fulfilled' ? lookup.value : undefined;
  attempt.userId = existingUser?.id ?? null;
  attempt.email = existingUser?.google_user_email ?? data.email;

  if (reserveResult === 'invalid') {
    return rejectIdentity(NextResponse.json({ error: 'INVALID_CODE' }, { status: 401 }));
  }
  if (reserveResult === 'too_many_attempts') {
    return rejectIdentity(NextResponse.json({ error: 'TOO_MANY_ATTEMPTS' }, { status: 429 }));
  }
  if (reserveResult === 'in_progress') {
    return rejectIdentity(NextResponse.json({ error: 'CODE_IN_PROGRESS' }, { status: 425 }));
  }

  let phase: 'reserved' | 'release' | 'committed' = 'reserved';
  // The session prepared for this request. It is created before the code is
  // finalized, so a request that ends without delivering it must revoke it.
  let preparedSessionId: string | undefined;
  let rateLimitAlreadyCheckedUserId: string | undefined;

  try {
    if (lookup.status === 'rejected') throw lookup.reason;
    const email = existingUser?.google_user_email ?? getDeliveredEmailAddress(data.email);
    const eligibility = existingUser
      ? await checkDomainSignInEligibility(email, {
          knownExistingUser: { google_user_email: existingUser.google_user_email },
        })
      : await checkDomainSignInEligibility(email);
    if (!eligibility.ok) {
      phase = 'release';
      return rejectIdentity(eligibilityResponse(eligibility));
    }

    let verifiedAdmission = admission;
    if (!verifiedAdmission) {
      // An existing account's blocked status and rate limit are identity
      // gates: reject before admission rather than settling a user and
      // spending a decode.
      if (existingUser) {
        if (isBlockedAccount(existingUser)) {
          phase = 'release';
          return rejectIdentity(NextResponse.json({ error: 'BLOCKED' }, { status: 403 }));
        }
        const rateLimited = await userRateLimitResponse(request, existingUser.id);
        if (rateLimited) {
          phase = 'release';
          return rejectIdentity(rateLimited);
        }
        rateLimitAlreadyCheckedUserId = existingUser.id;
      }
      const verified = await verifyTokenAdmission(admissionPayload, telemetry);
      if (!verified.ok) {
        phase = 'release';
        return verified.response;
      }
      verifiedAdmission = verified.value;
      admission = verifiedAdmission;
      signingSecret = startNativeSigningSecret();
    }
    const secret = signingSecret ?? startNativeSigningSecret();

    const emailDomain = email.split('@')[1];
    // ── Step 4: User settlement ──────────────────────────────────────────
    const settled = await settleNativeSignIn({
      request,
      args: {
        google_user_email: email,
        google_user_name: email.split('@')[0],
        google_user_image_url: '',
        hosted_domain: emailDomain || hosted_domain_specials.email,
        provider: 'email',
        provider_account_id: email,
        display_name: null,
      },
      autoLinkToExistingUser: true,
      admission: verifiedAdmission,
      attempt,
      rateLimitAlreadyCheckedUserId,
    });
    if (!settled.ok) {
      phase = 'release';
      return settled.response;
    }
    const result = settled.value;

    // ── Step 5: Persist the attested key and the device session ─────────
    // Must run BEFORE code commit so a key collision does not burn the
    // sign-in code without issuing a credential.
    const created = await createNativeSignInSession({
      request,
      user: result.user,
      admission: verifiedAdmission,
      supportsRefresh: data.supportsRefresh,
      signingSecret: secret,
    });
    if (!created.ok) {
      phase = 'release';
      return created.response;
    }
    const session = created.value;
    preparedSessionId = session.sessionId;

    // ── Step 6: Consume the sign-in code AFTER key and session persistence ─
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

    return await deliverNativeSignIn({
      request,
      user: result.user,
      method: 'email',
      admission: verifiedAdmission,
      session,
      created: result.isNew,
      pendingLinkToken: data.pendingLinkToken,
      deferredSignInEvent: result.deferredSignInEvent,
      signingSecret: secret,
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

/** The settlement arguments of a verified Apple or Google identity. */
async function verifyProviderIdentity(
  data: Extract<NativeTokenRequest, { provider: 'apple' | 'google' }>,
  attempt: AuthAuditAttempt
): Promise<
  StepResult<{
    args: CreateOrUpdateUserArgs;
    autoLinkToExistingUser: boolean;
  }>
> {
  if (data.provider === 'apple') {
    const { idToken, nonce } = data;
    const verified = await verifyProviderToken(() => verifyNativeAppleIdToken(idToken, nonce));
    if (!verified.ok) return verified;
    const identity = verified.value;
    const refusal = await checkProviderIdentity('apple', identity, attempt, {
      autoLinkToExistingUser: true,
    });
    if (refusal) return { ok: false, response: refusal };
    return {
      ok: true,
      value: {
        args: {
          google_user_email: identity.email,
          google_user_name: data.fullName ?? identity.email.split('@')[0],
          google_user_image_url: '',
          hosted_domain: hosted_domain_specials.apple,
          provider: 'apple',
          provider_account_id: identity.sub,
          display_name: null,
        },
        // Verified id token enforces email_verified, so the credential proves the email.
        autoLinkToExistingUser: true,
      },
    };
  }

  const { serverAuthCode, googleClientId, idToken } = data;
  const verified = await verifyProviderToken<VerifiedGoogleIdToken>(async () => {
    if (serverAuthCode) {
      const { GOOGLE_CLIENT_ID } = await import('@kilocode/web-shared/lib/config.server');
      if (!googleClientId || googleClientId !== GOOGLE_CLIENT_ID) {
        return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
      }
      return exchangeNativeGoogleAuthCode(serverAuthCode);
    }
    if (idToken) {
      // ponytail: remove legacy idToken-only path after all shipped clients send
      // serverAuthCode and the legacy counter has drained.
      captureMessage('native_google_idtoken_legacy_count: 1');
      return verifyNativeGoogleIdToken(idToken);
    }
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  });
  if (!verified.ok) return verified;
  const identity = verified.value;
  // A verified id token proves the address only where Google is authoritative for it: a
  // Gmail address or a Workspace account (`hd`).
  const autoLinkToExistingUser = googleEmailIsAuthoritative(
    getDeliveredEmailAddress(identity.email),
    !!identity.hd
  );
  const refusal = await checkProviderIdentity('google', identity, attempt, {
    autoLinkToExistingUser,
  });
  if (refusal) return { ok: false, response: refusal };
  return {
    ok: true,
    value: {
      args: {
        google_user_email: identity.email,
        google_user_name: identity.name || '',
        google_user_image_url: identity.picture || '',
        hosted_domain: identity.hd ?? hosted_domain_specials.non_workspace_google_account,
        provider: 'google',
        provider_account_id: identity.sub,
        display_name: null,
      },
      autoLinkToExistingUser,
    },
  };
}

async function providerSignIn(
  request: Request,
  data: Extract<NativeTokenRequest, { provider: 'apple' | 'google' }>,
  admissionPayload: AdmissionPayload,
  telemetry: NativeTokenTelemetry,
  attempt: AuthAuditAttempt
): Promise<Response> {
  let admission: VerifyAdmissionOk | undefined;
  let signingSecret: Promise<string> | undefined;
  const rejectIdentity = (response: Response) => {
    if (!admission && response.status >= 400 && response.status < 500) {
      telemetry.requestRejected('identity_rejected');
    }
    return response;
  };

  // iOS verifies its local App Attest proof before the provider identity call
  // so an unknown-key recovery is answered without burning a single-use token.
  // Android verifies the provider credential (and linked-account gates) first
  // so an invalid credential never charges a Play Integrity decode.
  if (admissionPayload.platform === 'ios') {
    const verified = await verifyTokenAdmission(admissionPayload, telemetry);
    if (!verified.ok) return verified.response;
    admission = verified.value;
    signingSecret = startNativeSigningSecret();
  }

  const identity = await verifyProviderIdentity(data, attempt);
  if (!identity.ok) {
    return rejectIdentity(identity.response);
  }

  let verifiedAdmission = admission;
  let rateLimitAlreadyCheckedUserId: string | undefined;
  // A resolved existing account's rate limit is an identity gate: refuse
  // before admission (when still pending) and before settlement.
  if (attempt.userId) {
    const rateLimited = await userRateLimitResponse(request, attempt.userId);
    if (rateLimited) return rejectIdentity(rateLimited);
    rateLimitAlreadyCheckedUserId = attempt.userId;
  }
  if (!verifiedAdmission) {
    const verified = await verifyTokenAdmission(admissionPayload, telemetry);
    if (!verified.ok) return verified.response;
    verifiedAdmission = verified.value;
    admission = verifiedAdmission;
    signingSecret = startNativeSigningSecret();
  }
  const secret = signingSecret ?? startNativeSigningSecret();

  // ── Step 4: User settlement ──────────────────────────────────────────────
  const settled = await settleNativeSignIn({
    request,
    ...identity.value,
    admission: verifiedAdmission,
    attempt,
    rateLimitAlreadyCheckedUserId,
  });
  if (!settled.ok) {
    return settled.response;
  }
  const result = settled.value;

  // ── Step 5: Persist the attested key and the device session ─────────────
  const created = await createNativeSignInSession({
    request,
    user: result.user,
    admission: verifiedAdmission,
    supportsRefresh: data.supportsRefresh,
    signingSecret: secret,
  });
  if (!created.ok) {
    return created.response;
  }

  try {
    return await deliverNativeSignIn({
      request,
      user: result.user,
      method: data.provider,
      admission: verifiedAdmission,
      session: created.value,
      created: result.isNew,
      pendingLinkToken: data.pendingLinkToken,
      deferredSignInEvent: result.deferredSignInEvent,
      signingSecret: secret,
    });
  } catch (error) {
    await revokeAbandonedSession(created.value.sessionId);
    throw error;
  }
}

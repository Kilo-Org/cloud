import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import 'server-only';
import type { AccountBlockedRefusalReason } from '@kilocode/app-shared/auth';
import {
  validateAuthorizationHeader,
  isRejectedCredentialReason,
  presentedBearerToken,
  readKiloBearerSecret,
  warnIfNotBearerScheme,
  readNextAuthSecret,
} from '@kilocode/web-shared/lib/tokens';
import {
  CloudAgentNextRuntimeAuthorizationClaimSchema,
  RUNTIME_PROXY_ATTESTATION_HEADER,
  RuntimeProxyAttestationAudienceSchema,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { Socket } from 'node:net';
import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';

import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type { NextAuthOptions, JWT, LoggerInstance, Session } from 'next-auth';
import { getServerSession } from 'next-auth';
import { decode as decodeNextAuthToken } from 'next-auth/jwt';
import { guardNextAuthLogger } from '@kilocode/web-shared/lib/auth/next-auth-logger';
import { IS_DEVELOPMENT, ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { redirect } from 'next/navigation';
import type { Organization, User } from '@kilocode/db/schema';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { isDeviceSessionActive } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';
import { requestOrganizationId } from '@kilocode/worker-utils/account-access';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import jwt from 'jsonwebtoken';
import {
  logExceptInTest,
  sentryLogger,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import {
  authViaTokenFromHeaders,
  clientIpFromHeaders,
  emitAdminAccessEvent,
  emitPrivilegedAccessEvent,
  methodFromHeaders,
  routeFromHeaders,
  userAgentProductFromHeaders,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  deriveCredentialKind,
  isBrowserSessionCredential,
  type AdminRequestSurface,
  type PrivilegedActionClass,
  type PrivilegedCredentialKind,
  type PrivilegedTarget,
  type PrivilegedTargetKind,
  type StepUpRequirementPayload,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { actionClassForRoute } from '@kilocode/web-shared/lib/admin/privileged-inventory';
import {
  freshUtsSessionStepUpState,
  stepUpRefusalPayload,
  stepUpRequirement,
} from '@kilocode/web-shared/lib/admin/step-up-guard';
import { isOperationStepUpClass } from '@kilocode/web-shared/lib/admin/step-up-policy';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';
import {
  admitStaff,
  type StaffAdmissionResult,
  type StaffAuthorization,
  type StaffProof,
  type StaffRefusal,
} from '@kilocode/web-shared/lib/admin/admin-guard';
import type {
  AdminNetworkDenialReason,
  AdminNetworkRefusal,
} from '@kilocode/web-shared/lib/admin/admin-network';
import { z } from 'zod';
import { v5 as uuidv5 } from 'uuid';
import {
  isWebSessionCurrent,
  isWebSessionRevoked,
} from '@kilocode/web-shared/lib/web-session-revocation';
import {
  browserSessionCookieNames,
  browserSessionReadEpoch,
  cookieValues,
  hasNextAuthSessionCookie,
  isBrowserSessionBindingCurrent,
  isSecureBrowserAuthority,
  SessionCheckUnavailableError,
  throwIfSessionCheckUnavailable,
  utsBrowserSessionEnvironment,
  utsBrowserSessionServingEnvironment,
  type RequestSessionMintSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { createBrowserSessionSigner } from '@kilocode/web-shared/lib/uts-bff/browser-session-signer';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  browserReservationIsLive,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
  readBrowserAuthorityWithUser,
  type BrowserAuthority,
  type BrowserAuthorityFamily,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { findUserWithSsoAuthority } from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import type * as BrowserSessionModuleNamespace from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  UTS_TOKEN_EXCHANGE_ACTOR,
  isInteractiveUserUtsGrant,
  isServiceAccountUserId,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { isBenchmarkBotGrant } from '@kilocode/web-shared/lib/user/benchmark-bot-grant';
import { reportRetiredNextAuthCookieIgnored } from '@kilocode/web-shared/lib/user/retired-nextauth-cookie';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  isCloudAgentAuthorityHttpPathAllowed,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import {
  KILO_EXCHANGE_SAFE_CLAIM_NAMES,
  isKiloCredentialExchangeEligible,
  readVerifiedControlTokenSsoOrganizationId,
  verifyKiloTokenForPolicy,
  type KiloCredentialExchangeEligibilityPolicy,
  type KiloResourceAudiencePolicy,
  type KiloTokenPolicyClaims,
  type VerifiedKiloBearerContext,
} from '@kilocode/worker-utils/kilo-token-policy';
import { waitUntil } from '@vercel/functions';
import { NO_STORE_HEADERS, bearerChallengeHeader } from '@kilocode/sts-contracts/service-names';
import {
  KILO_API_RESOURCE_METADATA_PATH,
  type KiloApiUtsPolicy,
  type KiloApiUtsRoute,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  kiloApiBearerFamily,
  prewarmsFeedToken,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import type { KiloApiUtsRefusalCode } from '@kilocode/web-shared/lib/trpc/transport';
import {
  orgPendingInteractionsGrant,
  utsScopeEntry,
  type OrgPendingInteractionsGrant,
} from '@kilocode/uts-contracts';

// NextAuth calls a user-provided `debug` logger regardless of the `debug` option,
// and its debug payloads contain sensitive data (tokens, secrets, provider config).
// Only wire up the debug logger in local development.
// https://next-auth.js.org/configuration/options
const logger: LoggerInstance = guardNextAuthLogger({
  debug: IS_DEVELOPMENT ? logExceptInTest : () => {},
  warn: sentryLogger('NEXTAUTH', 'warning'),
  error: sentryLogger('NEXTAUTH', 'error'),
});

/**
 * The NextAuth options a session read uses. `getServerSession` drops the
 * providers, and a session read calls the `jwt` callback without a `trigger`,
 * for which the `authOptions` callback also returns the token unchanged. Reading
 * a session with these options therefore matches `authOptions`
 * (lib/user/next-auth-options) without loading the sign-in flows.
 */
export const sessionAuthOptions = {
  providers: [],
  logger, // Surfacing NextAuth internal logs/errors for diagnostics
  jwt: {
    async decode(params) {
      const token = await decodeNextAuthToken(params);
      return token && !Object.hasOwn(token, 'webBridgeGeneration') ? token : null;
    },
  },
  callbacks: {
    async jwt({ token }) {
      return token;
    },
    async session({ session, token }) {
      const castToken = token as unknown as JWT;
      session.user.id = castToken.sub;
      session.isAdmin = castToken.isAdmin || false;
      session.kiloUserId = castToken.kiloUserId;
      session.webSessionPepper = castToken.webSessionPepper ?? castToken.pepper ?? null;
      session.webSessionId = castToken.webSessionId;
      session.isNewUser = castToken.isNewUser || false;
      session.authProvider = castToken.authProvider;
      session.authenticatedAt = castToken.authenticatedAt;
      session.ssoSourceOrganizationId = castToken.ssoSourceOrganizationId;
      return session;
    },
  },
  pages: {
    signIn: '/users/sign_in',
    error: '/users/sign_in',
  },
  debug: !!getEnvVariable('DEBUG_AUTH'),
} satisfies NextAuthOptions;

/**
 * The browser-session signer through `browser-session-signer.ts`: a failed read answers an
 * unavailable session and logs that failure's sanitized reason once per report window. Any last
 * good value it serves is the STS client's own, within the client's stale deadline.
 */
const readBrowserSessionSigner = createBrowserSessionSigner({ read: readNextAuthSecret });

export async function readSessionAuthOptions() {
  return { ...sessionAuthOptions, secret: await readBrowserSessionSigner() };
}

/**
 * False on apps/ai-gateway, whose next.config `env` inlines
 * `KILO_BROWSER_SESSIONS` at build time. The gateway authenticates by bearer
 * token only, so every session read there answers "no session".
 */
function acceptsBrowserSessions(): boolean {
  return process.env.KILO_BROWSER_SESSIONS !== 'disabled';
}

/**
 * Reads the NextAuth session, treating a session read that throws as no
 * session. With the JWT strategy the read only parses and re-serializes request
 * cookies, so a throw means the cookies are unusable, for example a malformed
 * cookie name that `cookie.serialize` rejects while NextAuth clears an invalid
 * session token. Any other failure is rethrown so it stays visible. Only on
 * unregistered deployments without UTS browser sessions does a bare NextAuth
 * session sign anyone in; where UTS serves, that cookie is the retired browser credential.
 */
async function readSession(
  cookieHeader: string | null,
  onVerifiedToken: ((token: Record<string, unknown>) => void) | undefined,
  requestHeaders: Headers
): Promise<Session | null> {
  // A request without a NextAuth cookie is never decoded; where UTS serves browser sessions, the
  // NextAuth cookie is the retired credential and is never decoded either. The second case is
  // reported once for the request, so a ramp step that retires browsers is visible at the gate.
  if (!acceptsBrowserSessions() || !hasNextAuthSessionCookie(cookieHeader)) {
    return null;
  }
  if (servesUtsBrowserSignIn()) {
    reportRetiredNextAuthCookieIgnored(requestHeaders);
    return null;
  }
  const options = await readSessionAuthOptions();
  const selectedOptions = onVerifiedToken
    ? {
        ...options,
        callbacks: {
          ...options.callbacks,
          async session(params: Parameters<typeof options.callbacks.session>[0]) {
            onVerifiedToken(params.token);
            return await options.callbacks.session(params);
          },
        },
      }
    : options;
  try {
    // NextAuth's one-argument overload reads ambient request headers and cookies. Give it
    // the caller's captured snapshot instead, so a read that outlives the response never
    // touches the request store that Next.js forbids inside `after()`.
    const request = new NextRequest(NEXTAUTH_URL, { headers: requestHeaders });
    const legacyRequest = Object.assign(new IncomingMessage(new Socket()), {
      headers: Object.fromEntries(request.headers),
      cookies: Object.fromEntries(request.cookies.getAll().map(({ name, value }) => [name, value])),
    });
    return await getServerSession(
      legacyRequest,
      new ServerResponse(legacyRequest),
      selectedOptions
    );
  } catch (error) {
    if (!isCookieValidationError(error)) throw error;
    warnExceptInTest(
      'NextAuth session read failed on malformed cookies; treating request as unauthenticated'
    );
    return null;
  }
}

const COOKIE_VALIDATION_ERROR_MESSAGE = /^(argument|option) \w+ (is invalid|must be a string)$/;

function isCookieValidationError(error: unknown): boolean {
  return error instanceof TypeError && COOKIE_VALIDATION_ERROR_MESSAGE.test(error.message);
}

/**
 * `readSession` with the presented session's own expiry. The Server Component `getServerSession`
 * drops `expires`, which in any case is the renewal NextAuth would sign, not the cookie's expiry.
 * Its session callback receives the token NextAuth just decrypted and verified, so that token's
 * `exp` is when the presented session ends. It is captured for this read only; NextAuth still
 * encodes its rolling token internally, but this read sends no renewed cookie.
 */
async function readSessionWithVerifiedExpiry(
  cookieHeader: string | null,
  requestHeaders: Headers
): Promise<{
  session: Session;
  expires: string;
} | null> {
  let verifiedExp: unknown;
  const session = await readSession(
    cookieHeader,
    token => {
      verifiedExp = token.exp;
    },
    requestHeaders
  );
  if (session === null) return null;
  if (typeof verifiedExp !== 'number' || !Number.isFinite(verifiedExp)) {
    throw new Error('NextAuth session read returned a session without a verified expiry');
  }
  return { session, expires: new Date(verifiedExp * 1000).toISOString() };
}

type RestrictedUtsBrowserSession = {
  status: 'restricted';
  userId: string;
  sessionId: string;
  webSessionPepper: string | null;
};

type BrowserAuthFailure = Extract<GetAuthResponse, { user: null }>;

type BrowserSessionFailure =
  // A selected UTS cookie can need retirement even though it proves no usable session.
  // `pending` requires issuer confirmation; `none` has no well-formed handle to end.
  | { status: 'signed_out'; retirement?: 'none' | 'pending' }
  | { status: 'unavailable'; retryAfterSeconds: number | null }
  | { status: 'refused'; httpStatus: number };

type ActiveBrowserSession<Expiry> = {
  status: 'signed_in';
  family: BrowserAuthorityFamily;
  expires: Expiry;
};

type BrowserSessionResolution = (
  | (ActiveBrowserSession<string | null> & {
      auth: Extract<GetAuthResponse, { user: User }>;
      authProvider?: string;
    })
  | (BrowserSessionFailure & {
      auth: BrowserAuthFailure;
      restrictedSession?: RestrictedUtsBrowserSession;
    })
) & { authorityRead?: BrowserAuthorityRead };

function browserSessionCheckUnavailable(retryAfterSeconds: number | null) {
  return authError(503, 'Session check unavailable', '?', {
    sessionCheckUnavailable: { retryAfterSeconds },
  });
}

function browserAdmissionFailure(
  auth: BrowserAuthFailure,
  restrictedSession?: RestrictedUtsBrowserSession
): BrowserSessionResolution {
  const unavailable = auth.sessionCheckUnavailable;
  return unavailable
    ? { status: 'unavailable', retryAfterSeconds: unavailable.retryAfterSeconds, auth }
    : { status: 'refused', httpStatus: auth.authFailedResponse.status, auth, restrictedSession };
}

function browserSignedOut(
  auth: BrowserAuthFailure = authError(401, 'Reauthentication required', '?', {
    credentialsRejected: true,
  }),
  retirement?: 'none' | 'pending'
): BrowserSessionResolution {
  return { status: 'signed_out', auth, retirement };
}

/**
 * The UTS browser session (design 5.5) of a request in a deployment that serves them. Null when
 * the request carries no UTS session cookie: the NextAuth session then decides, as before.
 * Otherwise the cookie is selected: the request belongs to the UTS family and this answer is
 * final. An ended, malformed, duplicate, unbound or refused UTS cookie is never replaced by a
 * NextAuth session of the same browser; a missing or failing setup, an outage or a failed account
 * read is 503 with `Retry-After`, never a sign-out. A staff request goes on to the same staff
 * admission as any browser session. Every refusal carries `utsBrowserRefusal`, keeps its
 * own status and flags, and is never cached. Its logs name no account. Only a session the app
 * authorized for an unblocked account moves its idle clock.
 */
type UtsBrowserSessionReadOptions = {
  freshIssuerRead?: boolean;
  touch?: false;
  /** Reuse an authority snapshot the caller already read for this exact cookie header. */
  authorityRead?: BrowserAuthorityRead;
};

async function resolveUtsBrowserSession(
  opts: RequiredPermissions,
  requestCookieHeader: string | null,
  scopedCredential?: {
    credential: string;
    authority: BrowserAuthority;
    user?: User | null;
    ssoAuthority?: SsoDomainAuthority;
  },
  { freshIssuerRead = false, touch }: UtsBrowserSessionReadOptions = {}
): Promise<BrowserSessionResolution | null> {
  if (!acceptsBrowserSessions()) return null;
  const environment =
    scopedCredential === undefined
      ? utsBrowserSessionEnvironment()
      : utsBrowserSessionServingEnvironment();
  if (environment === null) return null;
  const cookieHeader =
    scopedCredential === undefined
      ? requestCookieHeader
      : `${browserSessionCookieNames(environment).session}=${scopedCredential.credential}`;
  if (
    scopedCredential === undefined &&
    cookieValues(cookieHeader, browserSessionCookieNames(environment).session).length === 0
  ) {
    return null;
  }
  const utsRefusal = (auth: BrowserAuthFailure): BrowserAuthFailure => {
    auth.authFailedResponse.headers.set('cache-control', NO_STORE_HEADERS['cache-control']);
    return { ...auth, utsBrowserRefusal: true };
  };
  const ended = (retirement: 'none' | 'pending') =>
    browserSignedOut(
      utsRefusal(authError(401, 'Reauthentication required', '?', { credentialsRejected: true })),
      retirement
    );
  const unavailable = (retryAfterSeconds: number | null) =>
    browserAdmissionFailure(utsRefusal(browserSessionCheckUnavailable(retryAfterSeconds)));
  const loaded = await loadBrowserSessionSetup(
    scopedCredential === undefined ? 'issue' : 'existing'
  );
  if (loaded === null) return unavailable(UTS_RETRY_AFTER_SECONDS);
  const { bff, setup } = loaded;
  const read = freshIssuerRead
    ? await bff.readBrowserSession(setup, cookieHeader)
    : await bff.readBrowserSessionForRequest(setup, cookieHeader);
  if (read.status === 'unavailable') {
    // The shared read counts a rate-limited refusal once per issuer call; a fresh read answers
    // this one request, so it counts it here.
    if (read.counted !== true) {
      warnExceptInTest(`UTS browser session read unavailable: ${read.reason}`);
    }
    return unavailable(read.retryAfterSeconds);
  }
  if (read.status !== 'active') {
    return ended(read.status === 'ended' && read.wellFormedHandle ? 'pending' : 'none');
  }
  const { session, binding, handle } = read;
  if (scopedCredential !== undefined && session.subject !== scopedCredential.authority.user_id) {
    return browserSignedOut();
  }

  const admit = async (): Promise<BrowserSessionResolution> => {
    // Reuse the primary user row already fetched alongside `web_browser_authorities` when the
    // issuer read hit the warm isolate cache (no network wait between the SQL read and pepper
    // verification). Cold and fresh-issuer paths read the user and its SSO authority in one primary SELECT
    // after the issuer confirmed the session, so the pepper and block checks below stay on
    // the same fresh snapshot the serial user read gave, without a second SSO resolver read.
    const loaded =
      !freshIssuerRead && read.fromCache === true && scopedCredential?.user !== undefined
        ? { user: scopedCredential.user, ssoAuthority: scopedCredential.ssoAuthority }
        : await findUserWithSsoAuthority(session.subject, db);
    const user = loaded?.user;
    if (!user) return ended('pending');
    const pepper = user.web_session_pepper ?? null;
    if (!isBrowserSessionBindingCurrent(binding, pepper)) return ended('pending');
    const sso = await bff.browserSessionSsoDecision(user, session, loaded.ssoAuthority);
    if (sso.decision === 'refuse') {
      const auth = authError(403, `Access denied (${sso.reason})`, '?', {
        authorizationRefused: true,
        refusedAccount: { id: user.id, email: user.google_user_email ?? null },
      });
      return browserAdmissionFailure(
        utsRefusal(
          sso.reason === 'sso_required' || sso.reason === 'sso_organization_mismatch'
            ? { ...auth, browserSessionSsoRequired: true }
            : auth
        )
      );
    }
    const authTimeFromStepUp =
      session.auth_time > session.issued_at ||
      (session.amr.includes('passkey') && session.amr.length > 1);
    const auth = await validateUserAuthorization({
      kiloUserId: user.id,
      user,
      opts,
      isNewUser: false,
      fromDb: db,
      anonymousTelemetry: true,
      webSession: {
        id: session.session_id,
        pepper,
        authenticatedAt: session.auth_time,
        authTimeFromStepUp,
        ssoSourceOrganizationId: sso.ssoSourceOrganizationId,
      },
    });
    if (!auth.user) {
      return browserAdmissionFailure(
        utsRefusal(auth),
        scopedCredential !== undefined && auth.refusalReason
          ? {
              status: 'restricted',
              userId: user.id,
              sessionId: session.session_id,
              webSessionPepper: pepper,
            }
          : undefined
      );
    }
    if (
      touch !== false &&
      !isBlockedAccount(auth.user) &&
      !opts.allowRefusedAccountSelfCleanup &&
      bff.isBrowserSessionTouchDue(session)
    ) {
      const touched = await bff.touchBrowserSession(setup, handle);
      // A prepared hold masks the account even if the read just returned active or came from
      // cache/grace. Deny this request retryably and keep the cookie: the same cookie works
      // once the hold aborts and UTS confirms the session again.
      if (touched.kind === 'account_held') {
        warnExceptInTest('UTS browser session touch held; served no session for this request');
        return unavailable(touched.retryAfterSeconds);
      }
      if (touched.kind === 'ended') return ended('pending');
    }
    const utsPasskeyVerifiedAt = session.amr.includes('passkey')
      ? new Date(session.auth_time * 1000)
      : undefined;
    return {
      status: 'signed_in',
      family: 'uts',
      auth: {
        ...auth,
        browserSessionFamily: 'uts',
        ...(utsPasskeyVerifiedAt === undefined ? {} : { utsPasskeyVerifiedAt }),
        ...(session.sso_organization === undefined
          ? {}
          : { browserSessionSsoOrganization: session.sso_organization }),
        ...(scopedCredential === undefined
          ? {}
          : {
              scopedUtsBrowserSession: true,
              utsBrowserSession: {
                handle,
                expiresAt: session.expires_at,
                generation: scopedCredential.authority.generation,
                reservationLive: browserReservationIsLive(scopedCredential.authority),
                sso:
                  session.amr.includes('sso') && session.sso_connection !== undefined
                    ? {
                        connection: session.sso_connection,
                        organization: session.sso_organization ?? null,
                      }
                    : null,
              },
            }),
      },
      expires: new Date(session.expires_at * 1000).toISOString(),
      authProvider: auth.ssoSourceOrganizationId === undefined ? undefined : 'workos',
    };
  };

  try {
    return await admit();
  } catch (error) {
    const failure = findDatabaseQueryError(error);
    if (failure === null) throw error;
    reportAccountCheckFailure('browser_session', failure);
    return unavailable(UTS_RETRY_AFTER_SECONDS);
  }
}

let hasWarmScopedUtsSessionReadFn: ((cookieHeader: string | null) => boolean) | null = null;

/**
 * The UTS browser-session module and its setup, or null when this deployment cannot read the
 * selected cookie: no setup, or one that failed to build. Loaded only for a request with the
 * cookie where the switch is on, so the AI gateway and a deployment with the switch off never load
 * the UTS client or its key reader. A failure logs a fixed line only: a thrown key or setup
 * error's name or message may name configuration.
 */
type BrowserSessionModule = typeof BrowserSessionModuleNamespace;
let browserSessionModulePromise: Promise<BrowserSessionModule> | null = null;

async function loadBrowserSessionSetup(mode: 'issue' | 'existing') {
  try {
    // The dynamic import resolves once per isolate (it stays dynamic because a deployment
    // with the switch off must never load the UTS client or its key reader); a failed import
    // clears the cache so the next request retries it instead of serving the failure forever.
    browserSessionModulePromise ??=
      import('@kilocode/web-shared/lib/uts-bff/browser-session').catch(error => {
        browserSessionModulePromise = null;
        throw error;
      });
    const bff = await browserSessionModulePromise;
    hasWarmScopedUtsSessionReadFn = bff.hasWarmScopedUtsSessionRead;
    const setup = bff.browserSessionSetup(undefined, undefined, mode);
    return setup === null ? null : { bff, setup };
  } catch {
    warnExceptInTest('UTS browser session setup failed');
    return null;
  }
}

/**
 * The failed database statement in `error` or its causes, recognized by shape: Drizzle wraps every
 * failure of a statement, a driver or connection error included, in an error carrying the
 * statement and its bound parameters. The dependency graph holds more than one Drizzle copy, so
 * `instanceof` would miss a statement run through another copy.
 */
function findDatabaseQueryError(error: unknown): Error | null {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (
      'query' in current &&
      typeof current.query === 'string' &&
      'params' in current &&
      Array.isArray(current.params)
    ) {
      return current;
    }
    seen.add(current);
    current = current.cause;
  }
  return null;
}

const SAFE_DRIVER_CODE = /^[A-Z0-9_]{1,32}$/;

/**
 * Logs a database failure of a UTS account or admission read: a correlation id and the driver's
 * code (a SQLSTATE or a connection code such as `ECONNREFUSED`) only. The error's message, the
 * statement and its parameters (the subject id among them) never reach a log, Sentry or the
 * response.
 */
function reportAccountCheckFailure(
  path: 'bearer' | 'browser_session' | 'legacy_bearer',
  failure: Error
): void {
  const cause: unknown = failure.cause;
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  const driverCode = typeof code === 'string' && SAFE_DRIVER_CODE.test(code) ? code : 'unknown';
  console.warn(
    `uts account_check_unavailable [${path}] (${crypto.randomUUID()}): database ${driverCode}`
  );
}

const ScopedLegacyClaims = z.strictObject({
  webBridgeGeneration: z.uuid(),
  webBridgePepperBinding: z.string().regex(/^(?:none|[A-Za-z0-9_-]{43})$/),
  webSessionId: z.uuid(),
  authenticatedAt: z.int().nonnegative(),
  isNewUser: z.boolean(),
  authProvider: z.string(),
  ssoSourceOrganizationId: z.string().optional(),
  // Previously issued cookies may carry these claims; they no longer grant any authority.
  guidedMethodKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  guidedWorkos: z
    .strictObject({
      appOrganizationId: z.uuid(),
      workosOrganizationId: z.string().min(1).max(255),
    })
    .optional(),
  iat: z.int(),
  exp: z.int(),
  jti: z.string(),
});

async function resolveScopedBrowserSession(
  opts: RequiredPermissions,
  cookieHeader: string | null,
  utsOnly = false,
  options: UtsBrowserSessionReadOptions = {}
): Promise<BrowserSessionResolution | null> {
  if (!acceptsBrowserSessions()) return null;
  const secure = isSecureBrowserAuthority();
  const tagged = hasScopedBrowserAuthority(cookieHeader);
  if (!tagged && !hasBrowserBinding(cookieHeader)) {
    return null;
  }
  const canReusePreloadedUser =
    options.authorityRead === undefined &&
    !options.freshIssuerRead &&
    hasWarmScopedUtsSessionReadFn !== null &&
    hasWarmScopedUtsSessionReadFn(cookieHeader);
  const preloaded = canReusePreloadedUser
    ? await readBrowserAuthorityWithUser(cookieHeader, secure)
    : undefined;
  const authority =
    options.authorityRead ?? preloaded ?? (await readBrowserAuthority(cookieHeader, secure));
  if (authority.kind === 'initial' || authority.kind === 'unbound' || authority.kind === 'stale') {
    // An unused binding alone must not outrank a switch-off legacy session.
    return tagged ? { ...browserSignedOut(), authorityRead: authority } : null;
  }
  if (authority.kind === 'unavailable') {
    return {
      ...browserAdmissionFailure(browserSessionCheckUnavailable(null)),
      authorityRead: authority,
    };
  }
  if (authority.kind !== 'current') return { ...browserSignedOut(), authorityRead: authority };
  const { credential, authority: current } = authority;
  const preloadedUser = preloaded?.kind === 'current' ? preloaded : undefined;
  const authorityRead: BrowserAuthorityRead =
    preloadedUser === undefined
      ? authority
      : {
          kind: 'current',
          authority: current,
          credential,
          ...(authority.superseded && { superseded: authority.superseded }),
        };
  const ended = () => ({ ...browserSignedOut(), authorityRead });
  if (current.user_id === null) return ended();
  if (current.family === 'uts') {
    const result = await resolveUtsBrowserSession(
      opts,
      null,
      {
        credential,
        authority: current,
        user: preloadedUser?.user,
        ssoAuthority: preloadedUser?.ssoAuthority,
      },
      options
    );
    return { ...(result ?? browserSignedOut()), authorityRead };
  }
  if (utsOnly) return null;
  if (current.family !== 'nextauth') return ended();
  const secret = await readBrowserSessionSigner();
  const token = ScopedLegacyClaims.safeParse(
    await decodeNextAuthToken({ token: credential, secret }).catch(() => null)
  );
  if (!token.success || token.data.webBridgeGeneration !== current.generation) return ended();
  // Read the primary user row after async signer lookup + JWT decode so a pepper rotation or block
  // committed during verification cannot be missed.
  const user = await findUserById(current.user_id, db);
  if (
    !user ||
    isGoneOrDeletingBlockedReason(user.blocked_reason) ||
    !isBrowserSessionBindingCurrent(
      token.data.webBridgePepperBinding,
      user.web_session_pepper ?? null
    )
  ) {
    return ended();
  }
  // A local sign-out revoked this exact legacy session: a copied JWT must not resolve again,
  // while the account's other sessions (different ids) stay live.
  if (await isWebSessionRevoked(token.data.webSessionId)) return ended();
  const auth = await validateUserAuthorization({
    kiloUserId: current.user_id,
    user,
    opts,
    fromDb: db,
    isNewUser: token.data.isNewUser,
    webSession: {
      id: token.data.webSessionId,
      pepper: user.web_session_pepper ?? null,
      authenticatedAt: token.data.authenticatedAt,
      ssoSourceOrganizationId: token.data.ssoSourceOrganizationId,
      legacy: true,
    },
  });
  return auth.user
    ? {
        status: 'signed_in',
        family: 'nextauth',
        auth,
        expires: new Date(current.expires_at).toISOString(),
        authProvider: token.data.authProvider,
        authorityRead,
      }
    : { ...browserAdmissionFailure(auth), authorityRead };
}

export type ScopedUtsBrowserSession =
  | {
      status: 'active';
      user: User;
      userId: string;
      sessionId: string;
      /** Kilo source organization the browser session signed through, when SSO. */
      ssoSourceOrganizationId?: string;
      /** WorkOS organization attested by the live UTS session, when SSO. */
      browserSessionSsoOrganization?: string;
    }
  | RestrictedUtsBrowserSession;

/** Resolves only the current scoped UTS authority, never a bearer or a fallback cookie. */
export async function readScopedUtsBrowserSession(
  cookieHeader: string | null
): Promise<ScopedUtsBrowserSession | null> {
  const resolved = await resolveScopedBrowserSession({ adminOnly: false }, cookieHeader, true);
  if (resolved?.status === 'refused') return resolved.restrictedSession ?? null;
  if (resolved?.status !== 'signed_in' || resolved.family !== 'uts') return null;
  const { user, webSessionId, ssoSourceOrganizationId, browserSessionSsoOrganization } =
    resolved.auth;
  return webSessionId
    ? {
        status: 'active',
        user,
        userId: user.id,
        sessionId: webSessionId,
        ...(ssoSourceOrganizationId === undefined ? {} : { ssoSourceOrganizationId }),
        ...(browserSessionSsoOrganization === undefined ? {} : { browserSessionSsoOrganization }),
      }
    : null;
}

/** Checks the exact published UTS generation without letting a DBSC refresh extend its idle life. */
export async function checkScopedUtsBrowserSession(
  cookieHeader: string | null
): Promise<
  | { status: 'active'; generation: string }
  | { status: 'unavailable'; retryAfterSeconds: number | null }
  | { status: 'inactive' }
> {
  const resolved = await resolveScopedBrowserSession({ adminOnly: false }, cookieHeader, true, {
    freshIssuerRead: true,
    touch: false,
  });
  if (resolved?.status === 'unavailable') {
    return { status: 'unavailable', retryAfterSeconds: resolved.retryAfterSeconds };
  }
  const authority = resolved?.authorityRead;
  if (resolved?.status !== 'signed_in' || resolved.family !== 'uts') return { status: 'inactive' };
  if (authority?.kind !== 'current') return { status: 'inactive' };
  return { status: 'active', generation: authority.authority.generation };
}

/** The browser decision without account data or credentials. */
export type BrowserSessionState =
  | (ActiveBrowserSession<string> & { isNewUser: boolean })
  | BrowserSessionFailure;

export type BrowserSessionStateReadOptions = {
  /** Reuse a browser-authority snapshot already read for the same request. */
  authorityRead?: BrowserAuthorityRead;
  /** Request headers captured before async I/O, so the caller's cookie header is read once. */
  requestHeaders?: Headers;
};

export async function getBrowserSessionState(
  options?: BrowserSessionStateReadOptions
): Promise<BrowserSessionState> {
  return (await getBrowserSessionStateWithAuthority(options)).state;
}

/**
 * {@link getBrowserSessionState} beside the scoped authority read that decided it, when the
 * scoped path ran. A caller that must act on that same authority snapshot (the UTS start
 * route) reuses the row instead of reading it a second time; every downstream lock and CAS
 * still decides. Undefined on the unscoped UTS and legacy paths, which read no authority row.
 */
export async function getBrowserSessionStateWithAuthority(
  options: BrowserSessionStateReadOptions = {}
): Promise<{
  state: BrowserSessionState;
  authorityRead?: BrowserAuthorityRead;
}> {
  const requestHeaders = options.requestHeaders ?? (await headers());
  const result = await resolveBrowserSession({ adminOnly: false }, requestHeaders.get('cookie'), {
    includeVerifiedExpiry: true,
    requestHeaders,
    authorityRead: options.authorityRead,
  });
  if (result === null) return { state: { status: 'signed_out' } };
  const { status, authorityRead } = result;
  switch (status) {
    case 'signed_in':
      if (result.expires === null) throw new Error('Browser session has no verified expiry');
      return {
        state: {
          status,
          family: result.family,
          expires: result.expires,
          isNewUser: result.auth.isNewUser === true,
        },
        authorityRead,
      };
    case 'signed_out':
      return {
        state:
          result.retirement === undefined ? { status } : { status, retirement: result.retirement },
        authorityRead,
      };
    case 'unavailable':
      return { state: { status, retryAfterSeconds: result.retryAfterSeconds }, authorityRead };
    case 'refused':
      return { state: { status, httpStatus: result.httpStatus }, authorityRead };
  }
}

/**
 * Returns the signed-in user id of the request's browser session, or null. Where UTS is selected
 * a bare NextAuth cookie is the retired browser credential and never answers; the app-started
 * flow binding is required. This performs no authorization checks and never redirects; it is
 * used to decide where an OAuth callback error lands.
 */
export async function getUserFromSession(): Promise<{ id: string } | null> {
  if (!acceptsBrowserSessions()) return null;
  const requestHeaders = await headers();
  const cookieHeader = requestHeaders.get('cookie');
  const scoped = await resolveScopedBrowserSession({ adminOnly: false }, cookieHeader);
  if (scoped !== null) {
    return scoped.status === 'signed_in' && scoped.family === 'nextauth'
      ? { id: scoped.auth.user.id }
      : null;
  }
  const session = await readSession(cookieHeader, undefined, requestHeaders);
  return session?.kiloUserId ? { id: session.kiloUserId } : null;
}

export type RequiredPermissions = {
  adminOnly: boolean;
  DANGEROUS_allowBlockedUsers?: boolean;
  /**
   * Admits an account the authorization refuses — the R0 domain blacklist or
   * the R1 block — so it can end its own session. Only a request that does
   * nothing but that cleanup may set it: the app's sign-out has to end the
   * session server-side even while a refusal stands, or the app clears its
   * credentials and leaves a usable session and refresh token behind.
   */
  allowRefusedAccountSelfCleanup?: boolean;
  expectedAudience?: string;
  // Derive from an actual Request URL or fixed route path, never a request header.
  requestPathname?: string;
  /** Narrow legacy bearer admission to the credential used for account policy reads. */
  accountPolicyCredential?: true;
  /** The actual Request method when the caller has one; preferred over headers. */
  requestMethod?: string;
  requestHeaders?: Headers;
  /** How this admin read arrived; server components are not REST routes. */
  stepUpSurface?: AdminRequestSurface;
  /**
   * The exact record an admin request acts on, for its operation proof. It runs
   * only for an admin browser session that passed the current role, network,
   * session and pepper checks, receives that current primary row, and runs
   * before the proof is claimed, so the proof binds the id the handler will act
   * on. It must name the route's inventory target kind and must not throw for
   * ordinary input: an input it cannot resolve, or a caller it must not resolve
   * for, names a null id, and the handler then refuses without acting. A throw
   * or a different kind fails closed as STEP_UP_UNAVAILABLE.
   */
  requestTarget?: (currentUser: User) => Promise<PrivilegedTarget>;
  /** Server-selected Kilo API bearer policy. Absent on non-opted-in routes. */
  uts?: KiloApiUtsPolicy;
  /**
   * Defer the route's effective-membership read to the route (`'route'`). Validation keeps the
   * organization-id format and managed service-account checks; the route reads membership in the
   * same query as the data it serves.
   */
  organizationMembership?: 'route';
  /**
   * Verify a legacy HS256 credential once with `verifyKiloTokenForPolicy`, read its account row
   * once from the primary, and check a bound device session on the primary. The verified context
   * is returned for a credential exchange that would otherwise repeat the verification.
   */
  verifyBearerForPolicy?: true;
};

export type GetAuthResponse =
  | {
      user: null;
      authFailedResponse: NextResponse<FailureResult<string>>;
      /**
       * True when the request presented a credential that failed verification,
       * rather than presenting none. Such a request must not be downgraded to
       * an anonymous identity; see `isRejectedCredentialReason`.
       *
       * `authError` always sets this. It is optional only so existing callers
       * that construct a failure result directly keep compiling; absent means
       * false.
       */
      credentialsRejected?: boolean;
      /**
       * True when authorization refused a request that presented a credential.
       * The authentication response is the answer for such a request.
       */
      authorizationRefused?: boolean;
      /**
       * Set only when authorization refused the account itself — R0 (domain
       * blacklisted) or R1 (blocked account) — rather than the request. The
       * tRPC context turns it into the blocked-account refusal so the client
       * explains the block instead of signing the user out; every other
       * refusal (nonadmin, org membership, 401/400) leaves it unset.
       *
       * The two branches set different values because they promise different
       * things: R0 sets `email_domain_blocked`, which no client action can
       * change (the domain is on an admin-managed blacklist), while R1 sets
       * `account_blocked`, which support can lift, so only R1 may offer a
       * retry. Both stay refused, and the admission below is keyed on its
       * option, not this value.
       */
      refusalReason?: AccountBlockedRefusalReason;
      /**
       * The authenticated account that authorization refused (for example R0 domain blacklist, R1
       * blocked account, or legacy SSO policy refusal). Never grants access (`user` stays `null`);
       * lets auth routes attribute refusal audit entries to the known subject.
       */
      refusedAccount?: { id: string; email: string | null };
      rejectionReason?: 'empty_organization_context';
      /** Set when the admin network allowlist refused an admin. */
      adminNetworkDenial?: AdminNetworkDenialReason;
      /**
       * Set when the staff admission refused a missing or stale passkey proof,
       * or a request without a browser session. A server component renders the
       * verification interstitial from it.
       */
      stepUp?: StepUpRequirementPayload;
      /** Account whose refused proof the server-rendered recovery control belongs to. */
      stepUpUserId?: string;
      isNewUser?: undefined;
      organizationId?: Organization['id'];
      internalApiUse?: boolean;
      botId?: string;
      tokenSource?: string;
      deviceSessionId?: string;
      verifiedBearer?: undefined;
      cloudAgentAuthority?: CloudAgentAuthority;
      cloudAgentRuntimeProxied?: undefined;
      credential?: undefined;
      webSessionId?: undefined;
      webSessionPepper?: undefined;
      authenticatedAt?: undefined;
      authTimeFromStepUp?: undefined;
      ssoSourceOrganizationId?: undefined;
      /**
       * Set when the request's presented credential could not be checked (a browser session, a
       * legacy or account bearer, or a credential exchange): the request is neither signed in nor
       * signed out, and the answer is a retryable 503.
       */
      sessionCheckUnavailable?: { retryAfterSeconds: number | null };
      browserSessionFamily?: undefined;
      utsPasskeyVerifiedAt?: undefined;
      browserSessionSsoOrganization?: undefined;
      browserSessionSsoRequired?: true;
      scopedUtsBrowserSession?: undefined;
      utsBrowserSession?: undefined;
      /**
       * The selected bearer gate's final answer, with the code a client may act on; never
       * interpret it as a missing session.
       */
      utsRefusal?: KiloApiUtsRefusalCode;
      /**
       * Set only when an opted-in request that presented no credential at all got the UTS discovery
       * challenge (`withUtsDiscoveryChallenge`). It is not a bearer refusal: `utsRefusal` stays unset.
       */
      utsDiscoveryChallenge?: true;
      /**
       * Set on every final refusal of a selected UTS browser-session cookie: ended, refused,
       * unavailable (with `sessionCheckUnavailable`), or unreadable because this deployment's setup
       * is missing or failed. It never claims authentication: the response keeps its own status,
       * flags and client action, and no NextAuth session answers the request.
       */
      utsBrowserRefusal?: true;
      userBearerFamily?: undefined;
      /** Never set on a refusal: both are facts of a verified credential. */
      utsInteractiveSso?: undefined;
      signedOrganizationId?: undefined;
      controlTokenSsoOrganizationId?: undefined;
      utsPersonalScopeOnly?: undefined;
      orgPendingInteractionsGrant?: undefined;
      userBearerSid?: undefined;
      userBearerClientId?: undefined;
      utsGrant?: undefined;
    }
  | {
      user: User;
      authFailedResponse: null;
      credentialsRejected?: undefined;
      authorizationRefused?: undefined;
      refusalReason?: undefined;
      refusedAccount?: undefined;
      rejectionReason?: undefined;
      adminNetworkDenial?: undefined;
      stepUp?: undefined;
      isNewUser?: boolean;
      organizationId?: Organization['id'];
      internalApiUse?: boolean;
      botId?: string;
      tokenSource?: string;
      deviceSessionId?: string;
      /** Verified once under the legacy token policy when `verifyBearerForPolicy` was requested. */
      verifiedBearer?: VerifiedKiloBearerContext;
      cloudAgentAuthority?: CloudAgentAuthority;
      /** True only for a token whose runtime claim the Cloud Agent runtime proxy attested. */
      cloudAgentRuntimeProxied?: boolean;
      credential?: PrivilegedCredentialKind;
      /** Server-only per-session id for MFA step-up; never sent to the browser. */
      webSessionId?: string;
      /** Server-only pepper the session was minted with, for primary re-reads. */
      webSessionPepper?: string | null;
      /** Unix seconds when the browser session signed in. */
      authenticatedAt?: number;
      /** True when `authenticatedAt` reflects a UTS passkey step-up rather than sign-in. */
      authTimeFromStepUp?: boolean;
      /**
       * The WorkOS organization this browser session authenticated through,
       * recorded only when the session signed in through SSO. Server-only: it
       * is the provenance a management approval checks against the
       * organization the account's domain currently requires.
       */
      ssoSourceOrganizationId?: string;
      sessionCheckUnavailable?: undefined;
      /** `uts` when a UTS browser session (`kilo-web`) authenticated the request. */
      browserSessionFamily?: 'uts';
      /** UTS-verified passkey `auth_time` when the live UTS browser session `amr` includes `'passkey'`. */
      utsPasskeyVerifiedAt?: Date;
      /** The WorkOS organization attested by the live UTS session, independent of email domain. */
      browserSessionSsoOrganization?: string;
      /** Set only when the current scoped authority supplied the authenticated UTS credential. */
      scopedUtsBrowserSession?: true;
      /**
       * The session this scoped authority read, so a caller can mint from it and compare the
       * minted lifetime against its hard expiry without a second read of the primary.
       * `expiresAt` is Unix seconds. `generation` and `reservationLive` come from the same
       * authority row, so a caller binds to the exact generation without another read.
       */
      utsBrowserSession?: RequestSessionMintSession;
      utsRefusal?: undefined;
      utsDiscoveryChallenge?: undefined;
      utsBrowserRefusal?: undefined;
      /** `uts` only when a verified UTS user bearer authenticated the request. */
      userBearerFamily?: 'uts';
      /**
       * A verified interactive UTS user bearer's `amr`, for a receiver that resolves the target
       * organization after the gate: a personal token carries no organization, so the procedure
       * that names one applies that organization's live SSO policy. `ssoOrganizationId` is the
       * WorkOS organization the token signed through (`sso_org`), absent on a token minted
       * before that provenance was recorded.
       */
      utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
      /** The organization the credential itself signs, in canonical spelling. */
      signedOrganizationId?: string;
      /**
       * Verified WorkOS organization provenance on a non-exchangeable control token bound to
       * `opts.expectedAudience`. Absent on legacy bearers, API keys, and device tokens.
       */
      controlTokenSsoOrganizationId?: string;
      /**
       * Set only for a delegated MCP call token (`kilo-api:mcp.call`) whose signed tenant is
       * personal (`org: null`): the grant consented to the caller's personal namespace only, so
       * every organization target must fail closed even where a procedure derives its tenant
       * from a stored row instead of its input.
       */
      utsPersonalScopeOnly?: true;
      orgPendingInteractionsGrant?: OrgPendingInteractionsGrant & { environment: UtsEnvironment };
      /** That bearer's signed `sid` (its UTS grant), when it carries one. */
      userBearerSid?: string;
      /** That bearer's verified OAuth `client_id`, when it carries one. */
      userBearerClientId?: string;
      /** The verified UTS grant and the token metadata needed to recheck it. */
      utsGrant?: {
        sid: string;
        issuedAt: number;
        expiresAt: number;
        authenticatedAt?: number;
        kid?: string;
      };
    };

export async function getUserFromAuth(opts: RequiredPermissions): Promise<GetAuthResponse> {
  const headersList = opts.requestHeaders ?? (await headers());
  const result = await resolveUserFromAuth(opts, headersList);
  // Every admin audit event of one request carries the surface it arrived on,
  // so the same request lands in one inventory entry whichever way it resolves.
  const surface = opts.stepUpSurface ?? 'rest';

  const authViaToken = authViaTokenFromHeaders(headersList);
  const credential = deriveCredentialKind({
    authViaToken,
    tokenSource: result.tokenSource ?? null,
    internalApiUse: result.internalApiUse,
    delegatedWorkload: result.cloudAgentAuthority !== undefined,
    utsBrowserSession: result.browserSessionFamily === 'uts',
  });

  // Admin audit trail: emit exactly one identity-attributed event per authorized
  // admin request. Guarded strictly on adminOnly so the millions of
  // adminOnly:false calls never log.
  if (opts.adminOnly === true && (result.user || authViaToken)) {
    // One header read and one privileged-inventory lookup per admin request, so
    // the admission and the outcome event that reports it cannot name
    // different actions.
    const route = routeFromHeaders(headersList);
    const method = methodFromHeaders(headersList, opts.requestMethod);
    const { actionClass, inventoryId, targetKind } = actionClassForRoute({
      surface,
      route: route ?? '',
      method,
    });
    // A non-session credential never holds staff authority, so every bearer
    // outcome is a denial.
    const isBearer = !isBrowserSessionCredential(credential);
    const emitBearerDenied = (ip: string | null = clientIpFromHeaders(headersList)) => {
      if (!isBearer) return;
      emitPrivilegedAccessEvent({
        surface,
        user: result.user ?? undefined,
        credential,
        outcome: 'denied',
        actionClass,
        actionId: inventoryId,
        target: null,
        wouldBlock: true,
        userAgentProduct: userAgentProductFromHeaders(headersList),
        tokenSource: result.tokenSource ?? null,
        route,
        method,
        ip,
      });
    };

    if (!result.user) {
      emitBearerDenied();
      return result;
    }
    const admin = result.user;
    // One event per admin that passed the role and network checks, whatever
    // the proof decides.
    const emitAdminGuard = () =>
      emitAdminAccessEvent({
        surface,
        kind: 'admin_guard',
        user: admin,
        authViaToken,
        tokenSource: result.tokenSource ?? null,
        credential,
        wouldBlock: isBearer,
        route,
        method,
        userAgentProduct: userAgentProductFromHeaders(headersList),
        ip: clientIpFromHeaders(headersList),
      });

    let admitted: StaffAdmissionResult;
    try {
      admitted = await admitStaff({
        user: admin,
        // The admin browser auth read already asked primary and UTS without the shared cache.
        primaryUser: isBearer ? undefined : admin,
        credential,
        webSessionId: result.webSessionId,
        webSessionPepper: result.webSessionPepper,
        utsPasskeyVerifiedAt: result.utsPasskeyVerifiedAt,
        headers: headersList,
        surface,
        route,
        method,
        actionClass,
        proof: requestProof(opts.requestTarget, targetKind),
      });
    } catch (error) {
      // Fail closed. Only the proof check can throw here, after the role and
      // network checks passed: the step-up guard converts evaluation failures
      // itself, and this covers anything unexpected around it.
      emitAdminGuard();
      reportStepUpFailure('admin_step_up_rest', error);
      return authError(403, 'STEP_UP_UNAVAILABLE', admin.id, {
        stepUp: stepUpRefusalPayload(
          stepUpRequirement({ code: 'STEP_UP_UNAVAILABLE', actionClass, operation: null })
        ),
      });
    }

    if (!admitted.ok && admitted.refusal.kind === 'network') {
      // The network decision's address, never `x-forwarded-for`.
      emitBearerDenied(admitted.refusal.denial.clientAddress);
      return staffRefusalAuthFailure(admitted.refusal, result);
    }
    if (!admitted.ok && admitted.refusal.kind === 'not_staff') {
      emitBearerDenied();
      return staffRefusalAuthFailure(admitted.refusal, result);
    }
    emitAdminGuard();
    if (!admitted.ok) {
      emitBearerDenied();
      return staffRefusalAuthFailure(admitted.refusal, result);
    }
    return { ...result, user: admitted.admission.user, credential };
  }

  if (result.user) {
    return { ...result, credential };
  }
  return result;
}

type SessionReadOptions = {
  includeVerifiedExpiry?: true;
  requestHeaders?: Headers;
  /** Reuse an authority snapshot already read for this request instead of querying it again. */
  authorityRead?: BrowserAuthorityRead;
  /**
   * Ask UTS for the session instead of reusing this instance's read. Credential issuance and staff
   * step-up need the issuer's current answer, or a session the issuer ended elsewhere could act for
   * its account.
   */
  freshIssuerRead?: true;
};

/** A session read after the request headers were captured once, before any async I/O. */
type CapturedSessionReadOptions = SessionReadOptions & { requestHeaders: Headers };

/**
 * Reads the browser session only. A request that presents a credential is
 * refused, never downgraded to its session, because these callers mint or
 * exchange credentials and must not do so for a bearer caller.
 *
 * Both session-only entry points (`resolveSessionOnly` and
 * `getUserFromSessionForCredentialIssuanceOrRedirect`) take the
 * credential-presence answer from `authViaTokenFromHeaders` and differ only in
 * their outcome, a 401 versus a redirect, so the presence rule has one home.
 */
async function resolveSessionOnly(
  opts: RequiredPermissions,
  options?: SessionReadOptions
): Promise<GetAuthResponse & { verifiedExpiresAt?: string }> {
  const headersList = options?.requestHeaders ?? (await headers());
  if (authViaTokenFromHeaders(headersList)) {
    return authError(401, 'Unauthorized', '?');
  }

  return resolveUserFromSession(opts, headersList.get('cookie'), {
    ...options,
    requestHeaders: headersList,
    freshIssuerRead: true,
  });
}

/**
 * The proof of an admin REST request: bound to the record `requestTarget`
 * names for the current primary row, or to the route's target kind alone.
 */
function requestProof(
  requestTarget: RequiredPermissions['requestTarget'],
  targetKind: PrivilegedTargetKind
): StaffProof {
  if (!requestTarget) return { kind: 'request', target: { kind: targetKind, id: null } };
  let current: User | null = null;
  return {
    kind: 'request',
    // `admitStaff` calls `authorize` with the current primary row right before
    // it resolves the target.
    authorize: async currentUser => {
      current = currentUser;
    },
    target: async () => {
      if (!current) throw new Error('A request target needs the admitted primary row');
      const target = await requestTarget(current);
      if (target.kind !== targetKind) {
        throw new Error('A request target must name the route inventory target kind');
      }
      return target;
    },
  };
}

/**
 * The browser session for a credential issuance, from a fresh issuer read. A page that renders
 * for a blocked account too (and sends it on with `userOrRedirect`) passes
 * `DANGEROUS_allowBlockedUsers`, so one read answers both the account and its redirect.
 */
export async function getUserFromSessionForCredentialIssuance(
  options?: SessionReadOptions & { DANGEROUS_allowBlockedUsers?: true }
): Promise<GetAuthResponse & { verifiedExpiresAt?: string }> {
  const { DANGEROUS_allowBlockedUsers, ...readOptions } = options ?? {};
  return resolveSessionOnly(
    { adminOnly: false, DANGEROUS_allowBlockedUsers: DANGEROUS_allowBlockedUsers === true },
    readOptions
  );
}

/** One fresh issuer read per HTTP request, keyed on its headers: a tRPC batch shares it. */
const freshStaffSessionReads = new WeakMap<Headers, Promise<GetAuthResponse>>();

function freshStaffSessionAuth(headers: Headers): Promise<GetAuthResponse> {
  const prior = freshStaffSessionReads.get(headers);
  if (prior !== undefined) return prior;

  const started = getUserFromSessionForCredentialIssuance({ requestHeaders: headers });
  freshStaffSessionReads.set(headers, started);
  const evict = () => {
    if (freshStaffSessionReads.get(headers) === started) freshStaffSessionReads.delete(headers);
  };
  void started.then(result => {
    if (result.sessionCheckUnavailable) evict();
  }, evict);
  return started;
}

/**
 * How long a confirmed staff session answers a read-only staff request without asking the issuer
 * again. A polling admin page then spends at most twelve of the handle's sixty reads a minute; a
 * write and every operation proof always ask.
 */
const FRESH_STAFF_READ_REUSE_MS = 5_000;
const FRESH_STAFF_READ_REUSE_LIMIT = 10_000;
/**
 * Each confirmed session (by its user and the hashed cookie that carried it) until it expires,
 * with the browser-session read epoch it was confirmed under: a local sign-out or hold bumps
 * the epoch, and a confirmation from before the bump must not answer a later read.
 */
const confirmedStaffSessions = new Map<string, { expiresAt: number; epoch: number }>();

/**
 * Whether the issuer still holds the UTS browser session a staff request authenticated with, as
 * `admitStaff`'s `freshSession`. The request's own session read can trail the issuer by its cache
 * window, so every staff admission asks the issuer, and every admission of one HTTP request shares
 * that one read instead of spending the issuer's per-handle allowance once per procedure. A failed
 * read is not shared, so another procedure of the request asks again. Only a UTS session has an
 * issuer to ask, and a request without a cookie has no browser session behind it.
 */
export async function freshStaffSessionRefusal(params: {
  userId: string;
  webSessionId: string | undefined;
  credential: PrivilegedCredentialKind | undefined;
  headers: Headers;
  readOnly?: boolean;
}): Promise<StaffRefusal | null> {
  const { headers } = params;
  const cookie = headers.get('cookie');
  if (params.credential !== 'uts_session' || cookie === null) return null;
  const confirmation = createHash('sha256')
    .update(`${params.userId}\0${params.webSessionId}\0${cookie}`)
    .digest('base64');
  const epoch = browserSessionReadEpoch();
  const confirmed = confirmedStaffSessions.get(confirmation);
  if (confirmed !== undefined) {
    if (confirmed.epoch !== epoch || confirmed.expiresAt <= Date.now()) {
      confirmedStaffSessions.delete(confirmation);
    } else if (params.readOnly) {
      return null;
    }
  }
  const fresh = await freshStaffSessionAuth(headers);
  if (fresh.sessionCheckUnavailable) {
    confirmedStaffSessions.delete(confirmation);
    return {
      kind: 'session_unavailable',
      retryAfterSeconds: fresh.sessionCheckUnavailable.retryAfterSeconds,
    };
  }
  if (!fresh.user) {
    confirmedStaffSessions.delete(confirmation);
    return { kind: 'session_ended' };
  }
  if (
    fresh.browserSessionFamily !== 'uts' ||
    fresh.user.id !== params.userId ||
    fresh.webSessionId !== params.webSessionId
  ) {
    confirmedStaffSessions.delete(confirmation);
    return { kind: 'reauth' };
  }
  // Cache only when the epoch still matches the one captured before the
  // awaited issuer read: a revocation or hold that bumped the epoch while
  // the read was in flight must not leave this confirmation reusable.
  if (browserSessionReadEpoch() === epoch) {
    if (confirmedStaffSessions.size >= FRESH_STAFF_READ_REUSE_LIMIT) confirmedStaffSessions.clear();
    confirmedStaffSessions.set(confirmation, {
      expiresAt: Date.now() + FRESH_STAFF_READ_REUSE_MS,
      epoch,
    });
  }
  return null;
}

export function resetFreshStaffSessionReadsForTest(): void {
  confirmedStaffSessions.clear();
}

/**
 * Session-only read for MFA step-up. It refuses any bearer credential and
 * reads the primary so a proof minted a moment ago is usable immediately. The
 * caller still enforces the route's Origin check before trusting the session.
 *
 * This is one of the two staff requests that need no proof (the other is
 * `stepUp.getStatus`), because it mints the proof. The admission still checks
 * the current role, the network and the session.
 */
export async function getUserFromSessionForStepUp(): Promise<GetAuthResponse> {
  const headersList = await headers();
  const result = await resolveSessionOnly({ adminOnly: true }, { requestHeaders: headersList });
  if (!result.user) return result;
  const credential = deriveCredentialKind({
    authViaToken: false,
    utsBrowserSession: result.browserSessionFamily === 'uts',
  });
  const admitted = await admitStaff({
    user: result.user,
    primaryUser: result.user,
    credential,
    webSessionId: result.webSessionId,
    webSessionPepper: result.webSessionPepper,
    headers: headersList,
    surface: 'rest',
    route: routeFromHeaders(headersList),
    method: 'POST',
    actionClass: 'platform_read',
    proof: { kind: 'bootstrap' },
  });
  if (!admitted.ok) return staffRefusalAuthFailure(admitted.refusal, result);
  return { ...result, user: admitted.admission.user, credential };
}

/**
 * Staff authority for a REST handler or server component that serves ordinary
 * users too, such as an organization route that lets staff act without a
 * membership. Call it only on the staff branch, with the successful
 * `getUserFromAuth` result.
 *
 * It admits a request proof for exactly `actionClass` and `target`. An
 * optional `authorize` callback runs inside the admission, after the current
 * role, network and session checks and before the proof; it receives the
 * primary row and throws to refuse, and its error propagates unchanged, so a
 * path that validates an organization or grant first never spends a proof when
 * that fails. On success the result's `user` is the primary row; use it for
 * every later decision. A refusal has the same response shapes as
 * `getUserFromAuth({ adminOnly: true })`. It writes no audit event: the caller
 * records its own elevation.
 */
export async function requireStaffAuthorityForRequest(
  auth: Extract<GetAuthResponse, { authFailedResponse: null }>,
  params: {
    actionClass: PrivilegedActionClass;
    target: PrivilegedTarget;
    authorize?: StaffAuthorization;
    surface?: AdminRequestSurface;
    requestHeaders?: Headers;
    requestMethod?: string;
  }
): Promise<GetAuthResponse> {
  const headersList = params.requestHeaders ?? (await headers());
  const run = (passkeyAt: Date | undefined) =>
    admitStaff({
      user: auth.user,
      credential: auth.credential,
      webSessionId: auth.webSessionId,
      webSessionPepper: auth.webSessionPepper,
      utsPasskeyVerifiedAt: passkeyAt,
      headers: headersList,
      surface: params.surface ?? 'rest',
      route: routeFromHeaders(headersList),
      method: methodFromHeaders(headersList, params.requestMethod),
      actionClass: params.actionClass,
      proof: { kind: 'request', target: params.target, authorize: params.authorize },
      // `auth` came from the request's shared session read; staff authority asks the issuer.
      freshSession: readOnly =>
        freshStaffSessionRefusal({
          userId: auth.user.id,
          webSessionId: auth.webSessionId,
          credential: auth.credential,
          headers: headersList,
          readOnly,
        }),
    });
  let activePasskeyAt = auth.utsPasskeyVerifiedAt;
  let admitted = await run(activePasskeyAt);
  if (
    !admitted.ok &&
    admitted.refusal.kind === 'step_up' &&
    auth.browserSessionFamily === 'uts' &&
    auth.webSessionId &&
    !isOperationStepUpClass(params.actionClass) &&
    freshUtsSessionStepUpState(activePasskeyAt, params.actionClass) === null
  ) {
    const refreshed = await refreshUtsPasskeyVerifiedAt(
      headersList,
      auth.user.id,
      auth.webSessionId
    );
    if (freshUtsSessionStepUpState(refreshed, params.actionClass) !== null) {
      activePasskeyAt = refreshed ?? undefined;
      admitted = await run(activePasskeyAt);
    }
  }
  if (!admitted.ok) return staffRefusalAuthFailure(admitted.refusal, auth);
  return {
    ...auth,
    user: admitted.admission.user,
    ...(activePasskeyAt === undefined ? {} : { utsPasskeyVerifiedAt: activePasskeyAt }),
  };
}

/** The REST answer for a refused staff admission. */
function staffRefusalAuthFailure(
  refusal: StaffRefusal,
  admin: Pick<GetAuthResponse, 'internalApiUse' | 'tokenSource' | 'cloudAgentAuthority'> & {
    user: User;
  }
): GetAuthResponse {
  switch (refusal.kind) {
    case 'not_staff':
      return authError(403, 'Access denied (nonadmin)', admin.user.id, {
        authorizationRefused: true,
        internalApiUse: admin.internalApiUse,
        tokenSource: admin.tokenSource,
        cloudAgentAuthority: admin.cloudAgentAuthority,
      });
    case 'network':
      return adminNetworkAuthFailure(admin, refusal.denial);
    case 'reauth':
    case 'session_ended':
      return authError(401, 'Reauthentication required', admin.user.id);
    case 'session_unavailable':
      return browserSessionCheckUnavailable(refusal.retryAfterSeconds);
    case 'cross_origin':
      return authError(403, 'Cross-origin request refused', admin.user.id);
    case 'step_up':
      return authError(403, refusal.cause.code, admin.user.id, {
        stepUp: stepUpRefusalPayload(refusal.cause),
      });
  }
}

/** The 403 for an admin whose request the admin network allowlist refused. */
function adminNetworkAuthFailure(
  admin: Pick<GetAuthResponse, 'internalApiUse' | 'tokenSource' | 'cloudAgentAuthority'> & {
    user: User;
  },
  refusal: AdminNetworkRefusal
): GetAuthResponse {
  return authError(403, refusal.message, admin.user.id, {
    authorizationRefused: true,
    adminNetworkDenial: refusal.reason,
    internalApiUse: admin.internalApiUse,
    tokenSource: admin.tokenSource,
    cloudAgentAuthority: admin.cloudAgentAuthority,
  });
}

export async function getUserFromSessionForCredentialIssuanceOrRedirect(
  loggedOutRedirectUrl = '/users/sign_in'
): Promise<User> {
  const headersList = await headers();
  if (authViaTokenFromHeaders(headersList)) {
    redirect(await appendCallbackPath(loggedOutRedirectUrl, headersList));
  }

  return userOrRedirect(
    await resolveUserFromSession(
      { adminOnly: false, DANGEROUS_allowBlockedUsers: true },
      headersList.get('cookie'),
      { freshIssuerRead: true, requestHeaders: headersList }
    ),
    loggedOutRedirectUrl,
    { requestHeaders: headersList }
  );
}

/** A browser session's account and how that same session signed in. */
export type BrowserSignIn = {
  user: User;
  authProvider?: string;
  ssoSourceOrganizationId?: string;
};

/**
 * The request's browser session and its sign-in provenance, both from one read, so the account a
 * page acts for and the provenance it presents never come from different credentials. A request
 * that presents a bearer credential is sent to sign-in, never admitted by its bearer or downgraded
 * to a cookie; an unchecked browser session throws `SessionCheckUnavailableError`. A UTS session names
 * only the SSO organization its admission verified, and no NextAuth cookie of the browser speaks
 * for it; a NextAuth session names its own provider and organization.
 */
export async function getBrowserSignInOrRedirect(
  loggedOutRedirectUrl: string
): Promise<BrowserSignIn> {
  const headersList = await headers();
  if (authViaTokenFromHeaders(headersList)) {
    redirect(await appendCallbackPath(loggedOutRedirectUrl, headersList));
  }
  const opts = { adminOnly: false, DANGEROUS_allowBlockedUsers: true };
  const cookieHeader = headersList.get('cookie');
  const result = await resolveBrowserSession(opts, cookieHeader, {
    requestHeaders: headersList,
  });
  const auth = result?.auth ?? authError(401, 'Unauthorized', '?');
  return {
    user: await userOrRedirect(auth, loggedOutRedirectUrl, { requestHeaders: headersList }),
    authProvider: result?.status === 'signed_in' ? result.authProvider : undefined,
    ssoSourceOrganizationId:
      result?.status === 'signed_in' ? result.auth.ssoSourceOrganizationId : undefined,
  };
}

async function verifyKiloApiBearer(
  requestHeaders: Headers,
  policy: KiloResourceAudiencePolicy = { audience: KILO_API_AUDIENCE, mode: 'allow-legacy' }
) {
  const token = extractBearerToken(requestHeaders.get('authorization'));
  if (!token) return null;
  const secret = await readKiloBearerSecret(token);
  if (!secret) return null;
  try {
    return await verifyKiloTokenForPolicy(token, secret, policy);
  } catch {
    return null;
  }
}

export async function getUserFromInstanceSetupBearer(requestHeaders: Headers, audience: string) {
  const auth = await verifyKiloApiBearer(requestHeaders, { audience, mode: 'required' });
  if (!auth) return null;
  const { userId, claims } = auth;
  const { instanceId, organizationId, deviceSessionId } = claims;
  if (
    claims.aud !== audience ||
    claims.tokenPurpose !== 'delegated-workload' ||
    claims.credentialExchange !== false ||
    claims.env !== process.env.NODE_ENV ||
    instanceId === undefined
  ) {
    return null;
  }
  const user = await findUserById(userId, db);
  if (!user || user.is_bot || !isKiloUserCredentialPepperCurrent(claims, user.api_token_pepper)) {
    return null;
  }
  const result = await validateUserAuthorization({
    kiloUserId: userId,
    user,
    opts: { adminOnly: false },
  });
  if (!result.user) return { authFailedResponse: result.authFailedResponse };
  if (deviceSessionId !== undefined) {
    const session = await checkDeviceSession(deviceSessionId, userId, {
      read: 'primary',
      refusal: 'plain',
    });
    if (!session.accepted) return null;
  }
  return {
    authFailedResponse: null,
    user,
    instanceId: instanceId.toLowerCase(),
    organizationId: organizationId?.toLowerCase() ?? null,
  };
}

export async function getUserFromBearerForCredentialExchange(
  requestHeaders: Headers,
  policy: KiloCredentialExchangeEligibilityPolicy
): Promise<GetAuthResponse> {
  const auth = await verifyKiloApiBearer(requestHeaders).catch(() => 'unavailable' as const);
  if (auth === 'unavailable') return credentialCheckUnavailable('Token verification unavailable');
  if (!auth) return authError(401, 'Unauthorized', '?');

  if (auth.claims.env !== process.env.NODE_ENV) {
    return authError(401, 'Unauthorized', auth.userId);
  }

  return withLegacyAccountCheck(async () => {
    const user = await findUserById(auth.userId, db);
    if (!user || !isKiloUserCredentialPepperCurrent(auth.claims, user.api_token_pepper)) {
      return authError(401, 'Unauthorized', auth.userId);
    }

    const result = await validateUserAuthorization({
      kiloUserId: auth.userId,
      user,
      opts: { adminOnly: false },
      isNewUser: false,
    });
    if (!result.user) return result;
    const refusedAccount = { id: user.id, email: user.google_user_email ?? null };
    if (!isKiloCredentialExchangeEligible(auth, policy)) {
      return authError(401, 'Unauthorized', auth.userId, { refusedAccount });
    }
    // A credential exchange mints a fresh credential, so its device-session
    // check reads the primary like `getUserFromAccountBearer`: a session
    // revoked on another instance must not exchange inside the per-instance
    // cache window and extend the revoked access by the new credential's life.
    const { deviceSessionId } = auth.claims;
    if (deviceSessionId !== undefined) {
      const session = await checkDeviceSession(deviceSessionId, auth.userId, {
        read: 'primary',
        refusal: 'rejected-credential',
      });
      if (!session.accepted) {
        return authError(401, DEVICE_SESSION_INACTIVE_MESSAGE, auth.userId, {
          credentialsRejected: session.credentialsRejected,
          refusedAccount,
        });
      }
      return { ...result, deviceSessionId };
    }
    return result;
  });
}

// Spreading the shared `ReadonlySet<string>` widens the literal array to `string[]`, so the
// `satisfies` that used to type-check the whole allow-list sits on the account-only claims.
const accountOnlyClaimNames = [
  'deviceSessionId',
  'organizationId',
  'organizationRole',
] satisfies (keyof KiloTokenPolicyClaims)[];

const accountBearerClaimNames: ReadonlySet<string> = new Set([
  ...KILO_EXCHANGE_SAFE_CLAIM_NAMES,
  ...accountOnlyClaimNames,
]);

export async function getUserFromAccountBearer(
  requestHeaders: Headers,
  options?: { organizationHeader?: string | null }
): Promise<GetAuthResponse> {
  const auth = await verifyKiloApiBearer(requestHeaders).catch(() => 'unavailable' as const);
  if (auth === 'unavailable') return credentialCheckUnavailable('Token verification unavailable');
  if (!auth) return authError(401, 'Unauthorized', '?');

  const { userId, claims, claimNames } = auth;
  const { tokenPurpose, deviceSessionId, credentialExchange } = claims;
  if (
    claims.env !== process.env.NODE_ENV ||
    claims.apiTokenPepper === undefined ||
    credentialExchange === true ||
    !claimNames.every(name => accountBearerClaimNames.has(name)) ||
    (tokenPurpose !== undefined &&
      tokenPurpose !== 'human-api' &&
      tokenPurpose !== 'device-access') ||
    (tokenPurpose === 'device-access' && deviceSessionId === undefined)
  ) {
    return authError(401, 'Unauthorized', userId);
  }
  return withLegacyAccountCheck(async () => {
    const user = await findUserById(userId, db);
    if (!user || user.is_bot || !isKiloUserCredentialPepperCurrent(claims, user.api_token_pepper)) {
      return authError(401, 'Unauthorized', userId);
    }
    const organizationHeader = options?.organizationHeader;
    const organizationId =
      organizationHeader === undefined
        ? claims.organizationId
        : requestOrganizationId(claims.organizationId, organizationHeader);
    const result = await validateUserAuthorization({
      kiloUserId: userId,
      user,
      opts: { adminOnly: false },
      organizationId: organizationHeader === undefined ? undefined : organizationId,
    });
    if (!result.user) return result;

    if (deviceSessionId !== undefined) {
      // This path answers immediately, so it reads the primary instead of the
      // cached answer: a session created moments ago must authenticate its first
      // request, and a revocation must not wait out the cache window. Its refusal
      // is plain — the rejected-credential flag is deliberately not set here —
      // because this path reports only that the account binding no longer works.
      const session = await checkDeviceSession(deviceSessionId, userId, {
        read: 'primary',
        refusal: 'plain',
      });
      if (!session.accepted) {
        return authError(401, DEVICE_SESSION_INACTIVE_MESSAGE, userId);
      }
    }

    // Without a profile scope the caller authorizes the route against the signed binding.
    return {
      ...result,
      organizationId,
      ...(claims.organizationId !== undefined && {
        signedOrganizationId: claims.organizationId.toLowerCase(),
      }),
    };
  });
}

export async function getUserFromAccountBearerOrUts(
  headers: Headers,
  policy: KiloApiUtsRoute,
  organizationMembership: 'route'
): Promise<GetAuthResponse> {
  const authorization = headers.get('Authorization');
  if (authorization === null) {
    return withUtsDiscoveryChallenge(authError(401, 'Unauthorized', '?'), headers.get('Cookie'));
  }
  const resolved = await resolveKiloApiBearer(
    KILO_API_UTS_ACCOUNT_PERMISSIONS,
    policy,
    headers,
    authorization,
    organizationMembership
  );
  if (typeof resolved !== 'string') return resolved;
  return getUserFromAccountBearer(headers);
}

/** A route that admits only a Cloud Agent runtime's UTS token: no legacy bearer, no cookie. */
export async function getUserFromRuntimeUtsBearer(
  headers: Headers,
  policy: KiloApiUtsRoute & { runtimeActor: 'cloud-agent-next' }
): Promise<GetAuthResponse> {
  const resolved = await resolveKiloApiBearer(
    KILO_API_UTS_ACCOUNT_PERMISSIONS,
    policy,
    headers,
    headers.get('Authorization')
  );
  return typeof resolved === 'string' ? authError(401, 'Unauthorized', '?') : resolved;
}

const KILO_API_UTS_ACCOUNT_PERMISSIONS: RequiredPermissions = { adminOnly: false };

/**
 * Seconds a client waits before retrying while this instance cannot check a credential because
 * its verifier, browser signer or browser-session setup is unavailable, or the account read failed.
 */
const UTS_RETRY_AFTER_SECONDS = 60;

/**
 * A presented credential that could not be checked (its verifier or the account read is
 * unavailable): a retryable 503 that never downgrades to anonymous, never rejects the credential,
 * and carries no sign-out hint.
 */
function credentialCheckUnavailable(error: string): BrowserAuthFailure {
  return authError(503, error, '?', {
    authorizationRefused: true,
    sessionCheckUnavailable: { retryAfterSeconds: UTS_RETRY_AFTER_SECONDS },
  });
}

async function withLegacyAccountCheck(
  read: () => Promise<GetAuthResponse>
): Promise<GetAuthResponse> {
  try {
    return await read();
  } catch (error) {
    const failure = findDatabaseQueryError(error);
    if (failure === null) throw error;
    reportAccountCheckFailure('legacy_bearer', failure);
    return credentialCheckUnavailable('Account check unavailable');
  }
}

/** How a route's deferred organization read was authenticated; selects its refusal shape. */
export type DeferredOrganizationMembershipCredential =
  | 'legacy_bearer'
  | 'browser_session'
  | 'uts_bearer'
  | 'uts_browser_session';

function deferredCredentialLogIdentity(
  credential: DeferredOrganizationMembershipCredential,
  kiloUserId: string
): string {
  return credential === 'uts_bearer' || credential === 'uts_browser_session' ? '?' : kiloUserId;
}

/**
 * The refusal for a failed database read a route deferred out of the auth gate with
 * `organizationMembership: 'route'`. Returns null when `error` is not a failed database
 * statement, so the route keeps propagating programming errors.
 */
export function deferredOrganizationMembershipErrorResponse(
  error: unknown,
  credential: DeferredOrganizationMembershipCredential
): NextResponse<{ success: false; error: string }> | null {
  const failure = findDatabaseQueryError(error);
  if (failure === null) return null;
  if (credential === 'uts_bearer') {
    reportAccountCheckFailure('bearer', failure);
    return bearerGateRefusal(
      503,
      'account_check_unavailable',
      { error: 'temporarily_unavailable' },
      { 'retry-after': String(UTS_RETRY_AFTER_SECONDS) }
    ).authFailedResponse;
  }
  if (credential === 'browser_session' || credential === 'uts_browser_session') {
    reportAccountCheckFailure('browser_session', failure);
    const refusal = browserSessionCheckUnavailable(UTS_RETRY_AFTER_SECONDS);
    refusal.authFailedResponse.headers.set('cache-control', NO_STORE_HEADERS['cache-control']);
    return refusal.authFailedResponse;
  }
  reportAccountCheckFailure('legacy_bearer', failure);
  const refusal = credentialCheckUnavailable('Account check unavailable');
  refusal.authFailedResponse.headers.set('cache-control', NO_STORE_HEADERS['cache-control']);
  return refusal.authFailedResponse;
}

/**
 * The refusal for a non-member whose organization membership a route deferred out of the auth
 * gate, logged and marked uncached like the gate's own membership refusal.
 */
export function organizationMembershipRefusalResponse(
  kiloUserId: string,
  credential: DeferredOrganizationMembershipCredential
): NextResponse<{ success: false; error: string }> {
  const refusal = authError(
    403,
    'Access denied (not a member of the organization)',
    deferredCredentialLogIdentity(credential, kiloUserId),
    { authorizationRefused: true }
  );
  refusal.authFailedResponse.headers.set('cache-control', NO_STORE_HEADERS['cache-control']);
  return refusal.authFailedResponse;
}

/**
 * An answer of the `kilo-api` bearer gate. `utsRefusal` types it: routes and the tRPC context send
 * it unchanged, with its status, challenge and `Retry-After`, and never read it as a missing
 * session, so no client signs out or gets a re-sign-in notice for it. `body.error` is a code, never
 * a message: it is also the code the tRPC error data names. It is never cached. The request
 * presented a credential, so it is never answered as anonymous. Its log names the fixed reason
 * only, never the subject, an organization or an address.
 */
function bearerGateRefusal(
  status: number,
  reason: string,
  body: { error: string; scope?: string },
  headers: Record<string, string>
): BrowserAuthFailure {
  console.warn(`AUTH-FAIL ${status} (?): uts ${reason}`);
  return {
    user: null,
    authFailedResponse: NextResponse.json(
      { ...failureResult(body.error), ...(body.scope !== undefined && { scope: body.scope }) },
      { status, headers: { ...headers, ...NO_STORE_HEADERS } }
    ),
    credentialsRejected: true,
    authorizationRefused: false,
    utsRefusal: { error: body.error, ...(body.scope !== undefined && { scope: body.scope }) },
  };
}

function resourceMetadataUrl(resource: string | null): string | null {
  return resource === null ? null : `${resource}${KILO_API_RESOURCE_METADATA_PATH}`;
}

/**
 * A Bearer challenge (RFC 6750, RFC 9728). It names the resource metadata only when this instance
 * serves it, that is while it accepts UTS tokens and its verifier is configured.
 */
function bearerChallenge(
  error: 'invalid_token' | 'insufficient_scope',
  resource: string | null,
  scope?: string
): string {
  return bearerChallengeHeader({
    error,
    ...(scope === undefined ? {} : { scope }),
    resourceMetadataUrl: resourceMetadataUrl(resource),
  });
}

/** 403 `insufficient_scope`, naming the required scope when there is one. */
function utsInsufficientScope(
  reason: string,
  resource: string,
  requiredScope: string | null
): GetAuthResponse {
  return bearerGateRefusal(
    403,
    reason,
    { error: 'insufficient_scope', ...(requiredScope !== null && { scope: requiredScope }) },
    {
      'www-authenticate': bearerChallenge(
        'insufficient_scope',
        resource,
        requiredScope ?? undefined
      ),
    }
  );
}

/**
 * The bearer of a route that opted in to UTS. Answers `'legacy'` when the legacy path must run,
 * which is whenever the request carries no UTS bearer. Only a UTS bearer reaches the UTS verifier,
 * loaded on first use; the two families never fall back into each other. Only the delegated Kilo
 * MCP scopes admit an actor, and only
 * Kilo MCP through the broker exchange. A UTS request's only organization is the one the route
 * names, except that a Kilo MCP read carries its signed organization, whose membership is
 * rechecked on the primary: a personal route refuses a token bound to another organization and
 * any other organization header. A database failure while the account is read is a retryable
 * 503 that carries no part of the failure.
 */
async function resolveKiloApiBearer(
  opts: RequiredPermissions,
  uts: KiloApiUtsPolicy,
  headersList: Headers,
  authorization: string | null,
  organizationMembership: 'replica' | 'route' = 'replica'
): Promise<GetAuthResponse | 'legacy'> {
  if (opts.adminOnly) throw new Error('an admin route cannot accept UTS tokens');
  if (opts.expectedAudience !== undefined && opts.expectedAudience !== KILO_API_AUDIENCE) {
    throw new Error(`a UTS route serves ${KILO_API_AUDIENCE} only`);
  }
  const benchmarkBotOnly = 'benchmarkBotOnly' in uts && uts.benchmarkBotOnly === true;
  // A legacy (or absent) bearer runs the legacy path; only a UTS-shaped one reaches the verifier.
  if (authorization === null) return 'legacy';
  const token = extractBearerToken(authorization);
  if (token === null || benchmarkBotOnly || kiloApiBearerFamily(token) === 'legacy') {
    return 'legacy';
  }

  // Loaded here, not statically: the verifier, key-set, feed and STS client code stay out of
  // every route that imports this module until a request presents a UTS bearer.
  const transport = await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport');

  const verifierState = transport.kiloApiUserVerifier();
  if (verifierState.status === 'unconfigured') {
    return bearerGateRefusal(
      503,
      'verifier_unconfigured',
      { error: 'temporarily_unavailable' },
      { 'retry-after': String(UTS_RETRY_AFTER_SECONDS) }
    );
  }
  if ('refusal' in uts) return utsInsufficientScope('mixed_scopes', verifierState.resource, null);
  // The route's own organization is the only organization context, compared in its canonical
  // spelling. The shared verifier compares the signed `org` with it exactly and UTS signs the
  // canonical spelling (a Postgres `uuid`), so a path naming the same organization in another
  // case is not refused.
  let routeOrganizationId =
    uts.organizationId === undefined ? null : canonicalOrganizationId(uts.organizationId);
  // Read the feed's workload token alongside verification, so a cold feed or bootstrap call does
  // not spend its deadline minting it. Scheduling only: the verifier below decides.
  if (prewarmsFeedToken(token)) verifierState.prewarmFeedToken(waitUntil);
  const verified = await transport.verifyKiloApiUtsBearer(
    verifierState.verifier,
    authorization,
    { ...uts, ...(routeOrganizationId !== null && { organizationId: routeOrganizationId }) },
    waitUntil
  );
  if (!verified.ok) {
    return bearerGateRefusal(
      verified.status,
      verified.reason,
      { error: verified.error ?? 'invalid_token', scope: verified.body?.scope },
      verified.headers
    );
  }
  if (verified.credential !== 'access_token' || verified.caller.kind !== 'user') {
    return bearerGateRefusal(
      401,
      'caller_kind',
      { error: 'invalid_token' },
      { 'www-authenticate': bearerChallenge('invalid_token', verifierState.resource) }
    );
  }
  if (uts.refuseVerified === true) {
    return utsInsufficientScope('procedure_not_allowed', verifierState.resource, null);
  }
  const { subject, org, sessionId, clientId, actor } = verified.caller;
  const { claims } = verified;
  // A runtime lease never outlives its expiry within verifier skew.
  if (uts.runtimeActor !== undefined && claims.exp <= Math.floor(Date.now() / 1000)) {
    return bearerGateRefusal(
      401,
      'expired',
      { error: 'invalid_token' },
      { 'www-authenticate': bearerChallenge('invalid_token', verifierState.resource) }
    );
  }
  const mcpCall = uts.scope === KILO_API_MCP_CALL_SCOPE;
  const mcpRead = uts.scope === KILO_API_MCP_READ_SCOPE;
  const mcpDelegation = mcpCall || mcpRead;
  const actorAllowed =
    uts.runtimeActor !== undefined
      ? actor?.sub === uts.runtimeActor &&
        actor.act === undefined &&
        clientId === uts.runtimeActor &&
        claims.req === uts.runtimeActor &&
        claims.workflow_grant === true &&
        claims.workflow_root !== undefined
      : mcpDelegation
        ? actor?.sub === UTS_TOKEN_EXCHANGE_ACTOR &&
          actor.client_id === undefined &&
          actor.act === undefined &&
          claims.req === UTS_TOKEN_EXCHANGE_ACTOR
        : actor === null;
  let pendingGrant: (OrgPendingInteractionsGrant & { environment: UtsEnvironment }) | undefined;
  if (uts.orgPendingInteractions === true) {
    const grant = orgPendingInteractionsGrant(verified.claims);
    const scope = utsScopeEntry(uts.scope);
    if (
      grant === null ||
      scope === null ||
      verified.claims.exp - verified.claims.iat > scope.maxLifetimeSeconds
    ) {
      return utsInsufficientScope('client_not_allowed', verifierState.resource, uts.scope);
    }
    routeOrganizationId = grant.organizationId;
    pendingGrant = { ...grant, environment: verified.claims.env };
  } else if (!actorAllowed) {
    return utsInsufficientScope('actor_not_allowed', verifierState.resource, uts.scope);
  }
  // A call token names exactly the one procedure the policy resolved from this request; any other
  // token names none. A runtime route's workflow grant always carries its own signed target and
  // keeps that route's admission unchanged. The issuer signs the target, so a batch, another path
  // or a raw actor value can never substitute one.
  if (
    mcpCall
      ? typeof claims.target !== 'string' ||
        uts.target === undefined ||
        claims.target !== uts.target
      : uts.runtimeActor === undefined && claims.target !== undefined
  ) {
    return utsInsufficientScope('target_not_allowed', verifierState.resource, uts.scope);
  }
  const benchmarkGrant =
    uts.scope === KILO_API_AUTO_ROUTING_READ_SCOPE &&
    (claims.req !== undefined || claims.bot_user !== undefined);
  if (
    uts.benchmarkBotOnly
      ? !isBenchmarkBotGrant(claims)
      : benchmarkGrant && (uts.allowBenchmarkGrant !== true || !isBenchmarkBotGrant(claims))
  ) {
    return utsInsufficientScope('benchmark_grant_not_allowed', verifierState.resource, uts.scope);
  }
  // The receiver's own client allow-list, after verification and before any account read. Only
  // the receivers that name one enforce it; the shared verifier does not, because a scope's
  // registry clients do not bound every receiver (the Gateway applies its own CI policy).
  if (uts.allowedClients !== undefined && !uts.allowedClients.includes(clientId)) {
    return utsInsufficientScope('client_not_allowed', verifierState.resource, uts.scope);
  }
  // MCP delegates from the signed tenant and checks membership below. For all other scopes the
  // route selects the tenant. A signed `org` must equal the request's organization, so an
  // org-bound token never reaches a personal route, and an organization header may only repeat
  // it, so a header never upgrades a personal route. Refused before any database read.
  const signedOrganizationId = org === null ? null : canonicalOrganizationId(org);
  const organizationId = mcpDelegation ? signedOrganizationId : routeOrganizationId;
  if (mcpCall && (await uts.acceptsOrganization?.(signedOrganizationId)) !== true) {
    return bearerGateRefusal(403, 'org_mismatch', { error: 'org_mismatch' }, {});
  }
  const headerOrganizationId = headersList.get(ORGANIZATION_ID_HEADER);
  if (
    signedOrganizationId !== organizationId ||
    (headerOrganizationId !== null &&
      canonicalOrganizationId(headerOrganizationId) !== organizationId)
  ) {
    return bearerGateRefusal(403, 'org_mismatch', { error: 'org_mismatch' }, {});
  }

  // Default to checking membership on the replica. A route may instead authorize with its
  // own primary snapshot after this gate has verified the signed organization binding. The
  // global MCP resolvers do not recheck organization access, so their membership is read from
  // the primary and a committed removal takes effect on the next request.
  let result: GetAuthResponse;
  const accountDb = mcpDelegation && organizationId !== null ? db : readDb;
  try {
    const user = await findUserById(subject, accountDb);
    if ((uts.benchmarkBotOnly || benchmarkGrant) && user && !user.is_bot) {
      return bearerGateRefusal(403, 'benchmark_account', { error: 'access_denied' }, {});
    }
    const explicitRouteMembership = organizationMembership === 'route';
    const routeDeferredMembership =
      !explicitRouteMembership && opts.organizationMembership === 'route';
    // An interactive UTS bearer answers to the organization's live SSO policy right below, so
    // its membership must still be checked first: a non-member must be refused before any SSO
    // policy read can distinguish a required organization from an open one.
    const interactiveUtsSso = actor === null && isInteractiveUserUtsGrant(claims);
    result = await validateUserAuthorization({
      kiloUserId: subject,
      user,
      opts:
        routeDeferredMembership && !interactiveUtsSso
          ? { ...KILO_API_UTS_ACCOUNT_PERMISSIONS, organizationMembership: 'route' }
          : KILO_API_UTS_ACCOUNT_PERMISSIONS,
      isNewUser: false,
      organizationId:
        mcpDelegation ||
        organizationMembership === 'replica' ||
        opts.organizationMembership === 'route'
          ? (organizationId ?? undefined)
          : undefined,
      serviceAccountOrganizationId: organizationId ?? undefined,
      fromDb: accountDb,
      anonymousTelemetry: true,
    });
    // An interactive user token acting for an organization answers to that organization's live
    // SSO policy. A workload, bot or delegated token keeps its grant-based admission. The read
    // shares the membership check's connection, so its failure reaches the retryable 503 below.
    if (
      result.user &&
      organizationId !== null &&
      actor === null &&
      isInteractiveUserUtsGrant(claims) &&
      !(await admitsInteractiveOrganizationCredential(accountDb, {
        organizationId,
        amr: claims.amr,
        tokenOrganizationId: organizationId,
        ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
      }))
    ) {
      return bearerGateRefusal(403, 'sso_required', { error: 'access_denied' }, {});
    }
  } catch (error) {
    const failure = findDatabaseQueryError(error);
    if (failure === null) throw error;
    reportAccountCheckFailure('bearer', failure);
    return bearerGateRefusal(
      503,
      'account_check_unavailable',
      { error: 'temporarily_unavailable' },
      { 'retry-after': String(UTS_RETRY_AFTER_SECONDS) }
    );
  }
  if (!result.user) {
    // A verified token whose account or membership was refused: the gate's answer too, so a
    // route sends it unchanged rather than as a missing session. Its body keeps the account
    // refusal's own message; the code a tRPC client reads is the standard one for its status.
    const status = result.authFailedResponse.status;
    result.authFailedResponse.headers.set('cache-control', NO_STORE_HEADERS['cache-control']);
    if (status === 401) {
      result.authFailedResponse.headers.set(
        'www-authenticate',
        bearerChallenge('invalid_token', verifierState.resource)
      );
    }
    const error =
      status === 401 ? 'invalid_token' : status === 400 ? 'invalid_request' : 'access_denied';
    return { ...result, utsRefusal: { error } };
  }
  // Staff access is a browser-session matter (design 5.12): a UTS bearer carries no Kilo staff
  // permission, so no admin elevation or support grant stands in for membership on its request.
  return {
    ...result,
    user: {
      ...result.user,
      is_admin: false,
      is_super_admin: false,
      can_view_sessions: false,
      can_manage_credits: false,
      can_export_api_request_logs: false,
      can_use_internal_read_proxy: false,
      can_access_factory: false,
    },
    userBearerFamily: 'uts',
    ...(actor === null &&
      isInteractiveUserUtsGrant(claims) && {
        utsInteractiveSso: {
          amr: claims.amr,
          ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
        },
      }),
    ...(organizationId !== null && { signedOrganizationId: organizationId }),
    ...(mcpCall && organizationId === null && { utsPersonalScopeOnly: true as const }),
    ...(pendingGrant !== undefined && { orgPendingInteractionsGrant: pendingGrant }),
    ...(sessionId !== null && { userBearerSid: sessionId }),
    ...(typeof claims.client_id === 'string' && { userBearerClientId: claims.client_id }),
    ...(typeof claims.sid === 'string' && {
      utsGrant: {
        sid: claims.sid,
        issuedAt: claims.iat,
        expiresAt: claims.exp,
        ...(claims.auth_time !== undefined && { authenticatedAt: claims.auth_time }),
        ...(verified.kid !== undefined && { kid: verified.kid }),
      },
    }),
  };
}

/**
 * RFC 6750 section 3 and design 7: an opted-in request that presented no credential at all learns
 * where to get a UTS token. `resolveUserFromSession` calls it only for an opted-in route's request,
 * with that request's `Cookie` header, where no UTS browser session answered and NextAuth read no
 * session, on a request without an `Authorization` header. A request that still sends a browser
 * session cookie keeps the plain 401, as a revoked, accountless or refused session does: a NextAuth
 * one NextAuth rejected (expired or undecodable), or a UTS one this deployment did not read (its
 * switch off, or the cookie named for another environment). Only while this instance serves that
 * metadata (the mode admits UTS and the verifier is configured). No verifier, key set or feed
 * I/O; the verifier is only built.
 */
async function withUtsDiscoveryChallenge(
  unauthorized: Extract<GetAuthResponse, { user: null }>,
  cookieHeader: string | null
): Promise<GetAuthResponse> {
  if (mayCarryBrowserSessionCookie(cookieHeader)) return unauthorized;
  const transport = await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport');
  const state = transport.kiloApiUserVerifier();
  if (state.status !== 'ready') return unauthorized;
  unauthorized.authFailedResponse.headers.set(
    'www-authenticate',
    bearerChallengeHeader({ resourceMetadataUrl: resourceMetadataUrl(state.resource) })
  );
  unauthorized.authFailedResponse.headers.set('cache-control', NO_STORE_HEADERS['cache-control']);
  return { ...unauthorized, utsDiscoveryChallenge: true };
}

/** The UTS browser session cookie under each environment's name, read here or not. */
const UTS_SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set(
  (['production', 'development'] satisfies UtsEnvironment[]).map(
    environment => browserSessionCookieNames(environment).session
  )
);

/**
 * Whether a `Cookie` header holds a browser session cookie: one NextAuth's reader would take as its
 * session, under either prefix (by name, even if malformed or empty), or a UTS session cookie under
 * any environment's name. A presented session that was rejected or not read is never mistaken for
 * none.
 */
function mayCarryBrowserSessionCookie(cookieHeader: string | null): boolean {
  if (cookieHeader === null) return false;
  const hasNextAuthName = cookieHeader.split(';').some(pair => {
    const separator = pair.indexOf('=');
    const name = (separator === -1 ? pair : pair.slice(0, separator)).trim();
    return (
      name === 'next-auth.session-token' ||
      name === '__Secure-next-auth.session-token' ||
      name.startsWith('next-auth.session-token.') ||
      name.startsWith('__Secure-next-auth.session-token.')
    );
  });
  if (hasNextAuthName) return true;
  return [...UTS_SESSION_COOKIE_NAMES].some(name => cookieValues(cookieHeader, name).length > 0);
}

/**
 * Authoritatively re-reads the current UTS browser session to pick up a fresh passkey step-up
 * completed on UTS when a warm isolate still holds a pre-step-up cached read.
 */
export async function refreshUtsPasskeyVerifiedAt(
  headersList: Headers,
  expectedUserId: string,
  expectedSessionId: string
): Promise<Date | null> {
  if (!headersList.get('cookie')) return null;
  // A read-only confirmation can admit a read, but cannot supply a passkey timestamp.
  const auth = await freshStaffSessionAuth(headersList);
  return auth.browserSessionFamily === 'uts' &&
    auth.user?.id === expectedUserId &&
    auth.webSessionId === expectedSessionId
    ? (auth.utsPasskeyVerifiedAt ?? null)
    : null;
}

async function resolveUserFromVerifiedBearerPolicy(
  opts: RequiredPermissions,
  headersList: Headers,
  rawAuthorization: string | null
): Promise<GetAuthResponse> {
  const credential = extractBearerToken(rawAuthorization);
  if (credential === null || credential === 'anonymous') {
    return authError(401, 'Unauthorized - authentication required', '?', {
      credentialsRejected: false,
    });
  }
  let signingSecret: string;
  try {
    signingSecret = await readKiloBearerSecret(credential);
  } catch {
    return credentialCheckUnavailable('Token verification unavailable');
  }
  let verified: VerifiedKiloBearerContext;
  try {
    verified = await verifyKiloTokenForPolicy(credential, signingSecret, {
      audience: opts.expectedAudience ?? KILO_API_AUDIENCE,
      mode: 'allow-legacy',
    });
  } catch {
    return authError(401, 'Invalid API token', '?', { credentialsRejected: true });
  }

  const claims = verified.claims;
  const scope = claims.cloudAgentAuthority;
  if (
    scope &&
    (claims.env !== process.env.NODE_ENV ||
      !isCloudAgentAuthorityHttpPathAllowed(scope, opts.requestPathname))
  ) {
    return authError(401, 'Invalid scoped API token', claims.kiloUserId, {
      credentialsRejected: true,
      cloudAgentAuthority: scope,
    });
  }
  let cloudAgentRuntimeProxied = false;
  if (claims.runtimeAuthorization !== undefined) {
    const attestationAudience = RuntimeProxyAttestationAudienceSchema.safeParse(
      opts.expectedAudience ?? KILO_API_AUDIENCE
    );
    const attested =
      attestationAudience.success &&
      (await verifyRuntimeProxyAttestation({
        value: headersList.get(RUNTIME_PROXY_ATTESTATION_HEADER),
        secret: signingSecret,
        audience: attestationAudience.data,
        userId: verified.userId,
        authorizationId: claims.runtimeAuthorization.id,
        resourceId: claims.runtimeAuthorization.resourceId,
        bearer: credential,
      }));
    if (!attested) {
      return authError(401, 'Invalid API token', '?', { credentialsRejected: true });
    }
    cloudAgentRuntimeProxied = true;
  }
  if (scope && opts.adminOnly) {
    return authError(403, 'Scoped credentials cannot access admin APIs', scope.ownerId, {
      credentialsRejected: true,
      internalApiUse: claims.internalApiUse,
      tokenSource: claims.tokenSource,
      cloudAgentAuthority: scope,
    });
  }

  const kiloUserId = verified.userId;
  const deviceSessionId = claims.deviceSessionId;
  return withLegacyAccountCheck(async () => {
    const user = await findUserById(kiloUserId, db);
    if (!user) {
      return authError(401, 'User not found', kiloUserId);
    }
    if (!isKiloUserCredentialPepperCurrent(claims, user.api_token_pepper)) {
      return authError(401, 'Invalid API token', kiloUserId, {
        credentialsRejected: true,
        internalApiUse: claims.internalApiUse,
        tokenSource: claims.tokenSource,
        cloudAgentAuthority: scope,
      });
    }
    const headerOrganizationId = headersList.get(ORGANIZATION_ID_HEADER);
    if (scope && headerOrganizationId !== null && headerOrganizationId !== scope.organizationId) {
      return authError(403, 'Scoped organization mismatch', scope.ownerId, {
        credentialsRejected: true,
        internalApiUse: claims.internalApiUse,
        tokenSource: claims.tokenSource,
        cloudAgentAuthority: scope,
      });
    }
    const organizationId = scope
      ? (scope.organizationId ?? undefined)
      : requestOrganizationId(claims.organizationId, headerOrganizationId);
    const signedOrganizationId = (
      scope ? scope.organizationId : claims.organizationId
    )?.toLowerCase();
    const result = await validateUserAuthorization({
      kiloUserId,
      user,
      opts,
      isNewUser: false,
      organizationId,
      internalApiUse: claims.internalApiUse,
      fromDb: db,
      blacklistDb: db,
      botId: claims.botId,
      tokenSource: claims.tokenSource,
      deviceSessionId,
      deviceSessionCheck: 'primary',
      cloudAgentAuthority: scope,
      cloudAgentRuntimeProxied,
    });
    if (scope && !isCloudAgentAuthorityHttpPathAllowed(scope, opts.requestPathname)) {
      return authError(401, 'Cloud Agent authority has expired', scope.ownerId, {
        credentialsRejected: true,
        internalApiUse: claims.internalApiUse,
        tokenSource: claims.tokenSource,
        cloudAgentAuthority: scope,
      });
    }
    if (!result.user) return result;
    const controlTokenSsoOrganizationId =
      opts.expectedAudience !== undefined
        ? readVerifiedControlTokenSsoOrganizationId(claims, opts.expectedAudience)
        : undefined;
    return {
      ...result,
      ...(signedOrganizationId === undefined ? {} : { signedOrganizationId }),
      ...(controlTokenSsoOrganizationId === undefined ? {} : { controlTokenSsoOrganizationId }),
      verifiedBearer: verified,
    };
  });
}

async function resolveUserFromAuth(
  opts: RequiredPermissions,
  headersList: Headers
): Promise<GetAuthResponse> {
  // all calls from the extension including the openrouter proxy call use this auth method
  // also val.town and other blessed API users who are given their own custom JWTs use this path
  if (authViaTokenFromHeaders(headersList)) {
    const rawAuthorization = headersList.get('Authorization');
    if (opts.uts !== undefined) {
      const resolved = await resolveKiloApiBearer(opts, opts.uts, headersList, rawAuthorization);
      if (typeof resolved !== 'string') return resolved;
    }
    if (opts.verifyBearerForPolicy === true) {
      return await resolveUserFromVerifiedBearerPolicy(opts, headersList, rawAuthorization);
    }
    if (opts.accountPolicyCredential) {
      return getUserFromAccountBearer(headersList, {
        organizationHeader: headersList.get(ORGANIZATION_ID_HEADER),
      });
    }
    const bearer = extractBearerToken(rawAuthorization);
    // A header that presents no credential has nothing to decode or verify: answer it as
    // `validateAuthorizationHeader` would, without the decode and the secret read.
    if (
      (bearer === null || bearer === 'anonymous') &&
      presentedBearerToken(rawAuthorization) === null
    ) {
      warnIfNotBearerScheme(rawAuthorization);
      return authError(401, 'Unauthorized - authentication required', '?', {
        credentialsRejected: false,
      });
    }
    let decoded: ReturnType<typeof jwt.decode>;
    try {
      decoded = bearer ? jwt.decode(bearer) : null;
    } catch {
      return authError(401, 'Invalid API token', '?', { credentialsRejected: true });
    }
    let signingSecret: string;
    try {
      signingSecret = await readKiloBearerSecret(bearer);
    } catch {
      return credentialCheckUnavailable('Token verification unavailable');
    }
    const decodedPayload = decoded !== null && typeof decoded !== 'string' ? decoded : null;
    const decodedRuntimeAuthorization: unknown = decodedPayload?.runtimeAuthorization;
    const runtimeAuthorization = CloudAgentNextRuntimeAuthorizationClaimSchema.safeParse(
      decodedRuntimeAuthorization
    );
    const attestationAudience = RuntimeProxyAttestationAudienceSchema.safeParse(
      opts.expectedAudience ?? KILO_API_AUDIENCE
    );
    const runtimeProxyAttestationVerified =
      bearer !== null &&
      runtimeAuthorization.success &&
      attestationAudience.success &&
      typeof decodedPayload?.kiloUserId === 'string'
        ? await verifyRuntimeProxyAttestation({
            value: headersList.get(RUNTIME_PROXY_ATTESTATION_HEADER),
            secret: signingSecret,
            audience: attestationAudience.data,
            userId: decodedPayload.kiloUserId,
            authorizationId: runtimeAuthorization.data.id,
            resourceId: runtimeAuthorization.data.resourceId,
            bearer,
          })
        : false;
    const authorizationValidationResult = await validateAuthorizationHeader(headersList, {
      secret: signingSecret,
      expectedAudience: opts.expectedAudience,
      runtimeProxyAttestationVerified,
      requestPathname: opts.requestPathname,
    });
    if (authorizationValidationResult.error != undefined) {
      return authError(401, authorizationValidationResult.error, '?', {
        credentialsRejected: isRejectedCredentialReason(authorizationValidationResult.reason),
      });
    }

    const internalApiUse = authorizationValidationResult.internalApiUse;
    const tokenSource = authorizationValidationResult.tokenSource;
    const scope = authorizationValidationResult.cloudAgentAuthority;
    if (scope && opts.adminOnly) {
      return authError(403, 'Scoped credentials cannot access admin APIs', scope.ownerId, {
        credentialsRejected: true,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority: scope,
      });
    }
    const { kiloUserId, cloudAgentRuntimeProxied } = authorizationValidationResult;
    const webAdmission = !scope && acceptsBrowserSessions();
    // These routes read the profile and admission in one primary snapshot.
    // Other web routes keep the replica profile; the AI gateway keeps replica admission too.
    const primaryProfile =
      webAdmission &&
      !opts.adminOnly &&
      !cloudAgentRuntimeProxied &&
      (opts.requestPathname === '/api/user' ||
        opts.requestPathname === '/api/upload-cli-session-blob-v2');
    return withLegacyAccountCheck(async () => {
      let user = await findUserById(kiloUserId, scope || primaryProfile ? db : readDb);
      let deletedOnPrimary = false;
      if (primaryProfile && !user) {
        // A replica-only account rejects the credential; an unknown account is "User not found".
        const replica = await readDb.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, kiloUserId),
          columns: { id: true },
        });
        deletedOnPrimary = replica !== undefined;
      } else if (webAdmission && !primaryProfile && user) {
        const admission = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
          columns: {
            id: true,
            api_token_pepper: true,
            blocked_at: true,
            blocked_reason: true,
            is_admin: true,
            is_super_admin: true,
            can_view_sessions: true,
            can_manage_credits: true,
            can_export_api_request_logs: true,
            can_use_internal_read_proxy: true,
            can_access_factory: true,
          },
        });
        if (admission) user = { ...user, ...admission };
        else deletedOnPrimary = true;
      }

      if (
        deletedOnPrimary ||
        (user &&
          !isKiloUserCredentialPepperCurrent(authorizationValidationResult, user.api_token_pepper))
      ) {
        return authError(401, 'Invalid API token', kiloUserId, {
          credentialsRejected: true,
          internalApiUse,
          tokenSource,
          cloudAgentAuthority: scope,
        });
      }
      // A token-bound organization is signed; the request header is mutable.
      // Legacy and personal tokens intentionally continue to use the header.
      const headerOrganizationId = headersList.get(ORGANIZATION_ID_HEADER);
      if (scope && headerOrganizationId !== null && headerOrganizationId !== scope.organizationId) {
        return authError(403, 'Scoped organization mismatch', scope.ownerId, {
          credentialsRejected: true,
          internalApiUse,
          tokenSource,
          cloudAgentAuthority: scope,
        });
      }
      const organizationId = scope
        ? (scope.organizationId ?? undefined)
        : requestOrganizationId(authorizationValidationResult.organizationId, headerOrganizationId);
      // The token's own organization is signed, unlike the request header: it is what a procedure
      // naming another organization must be refused against.
      const signedOrganizationId = (
        scope ? scope.organizationId : authorizationValidationResult.organizationId
      )?.toLowerCase();
      const botId = authorizationValidationResult.botId;
      const deviceSessionId = authorizationValidationResult.deviceSessionId;

      const result = await validateUserAuthorization({
        kiloUserId,
        user,
        opts,
        isNewUser: false,
        organizationId,
        internalApiUse,
        fromDb: scope ? db : readDb,
        blacklistDb: webAdmission ? db : undefined,
        botId,
        tokenSource,
        deviceSessionId,
        cloudAgentAuthority: scope,
        cloudAgentRuntimeProxied,
      });
      if (scope && !isCloudAgentAuthorityHttpPathAllowed(scope, opts.requestPathname)) {
        return authError(401, 'Cloud Agent authority has expired', scope.ownerId, {
          credentialsRejected: true,
          internalApiUse,
          tokenSource,
          cloudAgentAuthority: scope,
        });
      }
      if (!result.user) return result;
      const controlTokenSsoOrganizationId =
        opts.expectedAudience !== undefined && decodedPayload !== null
          ? readVerifiedControlTokenSsoOrganizationId(decodedPayload, opts.expectedAudience)
          : undefined;
      if (signedOrganizationId === undefined && controlTokenSsoOrganizationId === undefined) {
        return result;
      }
      return {
        ...result,
        ...(signedOrganizationId === undefined ? {} : { signedOrganizationId }),
        ...(controlTokenSsoOrganizationId === undefined ? {} : { controlTokenSsoOrganizationId }),
      };
    });
  }

  // Administrative requests start on primary; verified sessions may retry only their account read.
  // They also ask the issuer for the session instead of reusing a cached read, so a session UTS
  // ended a moment ago never acts with staff authority.
  const cookieHeader = headersList.get('cookie');
  const discoveryCookieHeader =
    opts.uts !== undefined && !('benchmarkBotOnly' in opts.uts) ? cookieHeader : undefined;
  const cacheableRequestAuth = !opts.adminOnly && opts.requestTarget === undefined;
  if (cacheableRequestAuth) {
    const allowBlocked = opts.DANGEROUS_allowBlockedUsers === true ? 1 : 0;
    const cleanup = opts.allowRefusedAccountSelfCleanup === true ? 1 : 0;
    const discovery = discoveryCookieHeader !== undefined ? 1 : 0;
    const cacheKey = `${allowBlocked}:${cleanup}:${discovery}`;
    const siblingKey = `${allowBlocked === 1 ? 0 : 1}:${cleanup}:${discovery}`;
    const epoch = browserSessionReadEpoch();
    let perRequest = requestSessionAuthReads.get(headersList);
    if (perRequest === undefined) {
      perRequest = new Map();
      requestSessionAuthReads.set(headersList, perRequest);
    }
    const prior = perRequest.get(cacheKey);
    if (prior !== undefined && prior.epoch === epoch) {
      let priorResult: GetAuthResponse | null = null;
      try {
        priorResult = await prior.promise;
      } catch {
        // Fall through to this caller's own resolve if the prior read threw a transient error.
      }
      if (priorResult !== null) {
        if (priorResult.user === null) return cloneFailedAuthResponse(priorResult);
        if (browserSessionReadEpoch() === epoch) return priorResult;
      }
    }
    // Coalesce concurrent in-flight sibling `DANGEROUS_allowBlockedUsers` reads sharing the same
    // request `Headers` (e.g. tRPC batch or concurrent RSC Suspense boundaries) when the sibling
    // resolves to an authenticated unblocked user; blocked or refused outcomes fall through to
    // the exact key, and every entry evicts on settlement so subsequent mutations (pepper rotation,
    // sign-out, authority hold) are always observed immediately.
    const sibling = perRequest.get(siblingKey);
    if (sibling !== undefined && sibling.epoch === epoch) {
      let siblingResult: GetAuthResponse | null = null;
      try {
        siblingResult = await sibling.promise;
      } catch {
        // Fall through to this caller's own resolve if the sibling threw a transient error.
      }
      if (siblingResult !== null) {
        // Share failures whose outcome does not depend on `DANGEROUS_allowBlockedUsers` (401
        // ended/signed_out, 503 unavailable, 403 R0 domain blacklist, 403 SSO) before the epoch
        // guard: an ended/held issuer refusal bumps the epoch itself when evicting the read cache.
        if (siblingResult.user === null && siblingResult.refusalReason !== 'account_blocked') {
          return cloneFailedAuthResponse(siblingResult);
        }
        if (
          browserSessionReadEpoch() === epoch &&
          siblingResult.user !== null &&
          !isBlockedAccount(siblingResult.user)
        ) {
          return siblingResult;
        }
      }
    }
    const started = resolveUserFromSession(opts, cookieHeader, {
      discoveryCookieHeader,
      requestHeaders: headersList,
    });
    const entry = { epoch, promise: started };
    perRequest.set(cacheKey, entry);
    const evict = () => {
      if (perRequest.get(cacheKey) === entry) perRequest.delete(cacheKey);
    };
    void started.then(evict, evict);
    return started;
  }
  return resolveUserFromSession(opts, cookieHeader, {
    discoveryCookieHeader,
    freshIssuerRead: opts.adminOnly === true ? true : undefined,
    requestHeaders: headersList,
  });
}

function cloneFailedAuthResponse(result: GetAuthResponse): GetAuthResponse {
  if (result.user !== null) return result;
  return {
    ...result,
    authFailedResponse: new NextResponse(result.authFailedResponse.clone().body, {
      status: result.authFailedResponse.status,
      statusText: result.authFailedResponse.statusText,
      headers: new Headers(result.authFailedResponse.headers),
    }),
  };
}

/** Per-request memo of non-admin session auth keyed on the request's `Headers` instance and read epoch. */
const requestSessionAuthReads = new WeakMap<
  Headers,
  Map<string, { epoch: number; promise: Promise<GetAuthResponse> }>
>();

/**
 * `discoveryCookieHeader` is the request's `Cookie` header for an opted-in route (`null` when it
 * has none). Without it the request's cookies are unknown here, so a missing session never earns
 * the UTS discovery challenge.
 */
async function resolveUserFromSession(
  opts: RequiredPermissions,
  cookieHeader: string | null,
  options: CapturedSessionReadOptions & { discoveryCookieHeader?: string | null }
): Promise<GetAuthResponse & { verifiedExpiresAt?: string }> {
  const result = await resolveBrowserSession(opts, cookieHeader, options);
  if (result === null) {
    const unauthorized = authError(401, 'Unauthorized', '?');
    return options.discoveryCookieHeader !== undefined && !options.includeVerifiedExpiry
      ? withUtsDiscoveryChallenge(unauthorized, options.discoveryCookieHeader)
      : unauthorized;
  }
  return options.includeVerifiedExpiry && result.status === 'signed_in' && result.expires !== null
    ? { ...result.auth, verifiedExpiresAt: result.expires }
    : result.auth;
}

// Null is reserved for an absent session. A selected cookie's answer is final, even on failure.
async function resolveBrowserSession(
  opts: RequiredPermissions,
  cookieHeader: string | null,
  {
    includeVerifiedExpiry,
    requestHeaders,
    freshIssuerRead,
    authorityRead,
  }: CapturedSessionReadOptions
): Promise<BrowserSessionResolution | null> {
  try {
    const scoped = await resolveScopedBrowserSession(opts, cookieHeader, false, {
      freshIssuerRead,
      authorityRead,
    });
    if (scoped !== null) return scoped;
    const uts = await resolveUtsBrowserSession(opts, cookieHeader, undefined, { freshIssuerRead });
    if (uts !== null) return uts;

    const verified = includeVerifiedExpiry
      ? await readSessionWithVerifiedExpiry(cookieHeader, requestHeaders)
      : null;
    const session = includeVerifiedExpiry
      ? (verified?.session ?? null)
      : await readSession(cookieHeader, undefined, requestHeaders);
    if (session === null) return null;
    return await resolveNextAuthSession(session, opts, verified?.expires ?? null);
  } catch (error) {
    if (error instanceof SessionCheckUnavailableError) {
      return browserAdmissionFailure(browserSessionCheckUnavailable(error.retryAfterSeconds));
    }
    const failure = findDatabaseQueryError(error);
    if (failure === null) throw error;
    reportAccountCheckFailure('browser_session', failure);
    return browserAdmissionFailure(browserSessionCheckUnavailable(UTS_RETRY_AFTER_SECONDS));
  }
}

async function resolveNextAuthSession(
  session: Session,
  opts: RequiredPermissions,
  expires: string | null
): Promise<BrowserSessionResolution> {
  const maybeKiloUserId = session.kiloUserId;
  // A decoded session without an account id was still presented; it cannot earn discovery.
  if (!maybeKiloUserId) return browserSignedOut(authError(401, 'Unauthorized', '?'));

  // Read the full account row once from the primary (replaces serial replica user + primary pepper
  // lookups and replica-lag retry loops, keeping pepper and blocked status in one primary snapshot).
  const user = await findUserById(maybeKiloUserId, db);
  if (!user) {
    return browserSignedOut(authError(401, 'Unauthorized (D)', maybeKiloUserId));
  }

  if (!isWebSessionCurrent(session.webSessionPepper, user))
    return browserSignedOut(authError(401, 'Reauthentication required', maybeKiloUserId));

  // A local sign-out revoked this exact legacy session: a copied JWT must not resolve again.
  // Pre-claim tokens without a webSessionId name no session to revoke and skip the check.
  if (session.webSessionId && (await isWebSessionRevoked(session.webSessionId))) {
    return browserSignedOut(authError(401, 'Reauthentication required', maybeKiloUserId));
  }

  const auth = await validateUserAuthorization({
    kiloUserId: maybeKiloUserId,
    user,
    opts,
    isNewUser: session.isNewUser,
    fromDb: db,
    webSession: {
      id: session.webSessionId,
      pepper: session.webSessionPepper,
      authenticatedAt: session.authenticatedAt,
      ssoSourceOrganizationId: session.ssoSourceOrganizationId,
      legacy: true,
    },
  });
  return auth.user
    ? { status: 'signed_in', family: 'nextauth', auth, expires, authProvider: session.authProvider }
    : browserAdmissionFailure(auth);
}

/**
 * Returns the resolved user, or redirects a request that has none to the
 * callback-aware sign-in URL, or a blocked account to the blocked-account
 * page. This is the one place that answers both redirect cases.
 */
export async function userOrRedirect(
  auth: GetAuthResponse,
  loggedOutRedirectUrl: string,
  options?: { requestHeaders?: Headers }
): Promise<User> {
  // An unchecked browser session is not a signed-out request: no sign-in redirect.
  throwIfSessionCheckUnavailable(auth);
  if (!auth.user) {
    const headersList = options?.requestHeaders ?? (await headers());
    const signInUrl = await appendCallbackPath(loggedOutRedirectUrl, headersList);
    const pathname = headersList.get('x-pathname');
    // A browser that holds only the retired NextAuth credential is never signed in with it; the
    // Reconnect page offers the UTS sign-in and the next successful sign-in expires the cookie.
    if (
      pathname !== '/users/reconnect' &&
      hasNextAuthSessionCookie(headersList.get('cookie')) &&
      servesUtsBrowserSignIn()
    ) {
      const callbackPath = new URL(signInUrl, 'http://localhost').searchParams.get('callbackPath');
      redirect(
        callbackPath === null
          ? '/users/reconnect'
          : `/users/reconnect?${new URLSearchParams({ callbackPath })}`
      );
    }
    redirect(signInUrl);
  }
  if (isBlockedAccount(auth.user)) {
    redirect('/account-blocked');
  }
  return auth.user;
}

export async function getUserFromAuthOrRedirect(
  loggedOutRedirectUrl = '/users/sign_in'
): Promise<User> {
  const requestHeaders = await headers();
  return userOrRedirect(
    await getUserFromAuth({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders,
    }),
    loggedOutRedirectUrl,
    { requestHeaders }
  );
}

export async function signInUrlWithCallbackPath(): Promise<string> {
  return appendCallbackPath('/users/sign_in');
}

async function appendCallbackPath(url: string, requestHeaders?: Headers): Promise<string> {
  if (url.includes('callbackPath')) return url;
  const headersList = requestHeaders ?? (await headers());
  const pathname = headersList.get('x-pathname');
  if (pathname && pathname !== '/') {
    // Keep the request's query in the callback so a resume link does not lose
    // its `?at=` anchor across sign-in (see the `/cloud/sessions/<id>` route,
    // whose layout redirects before the page can build its own callbackPath).
    const search = headersList.get('x-search') ?? '';
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}callbackPath=${encodeURIComponent(`${pathname}${search}`)}`;
  }
  return url;
}

function authError(
  status: number,
  error: string,
  kiloUserId: string,
  options?: {
    credentialsRejected?: boolean;
    authorizationRefused?: boolean;
    refusalReason?: AccountBlockedRefusalReason;
    refusedAccount?: { id: string; email: string | null };
    rejectionReason?: 'empty_organization_context';
    internalApiUse?: boolean;
    tokenSource?: string;
    cloudAgentAuthority?: CloudAgentAuthority;
    stepUp?: StepUpRequirementPayload;
    adminNetworkDenial?: AdminNetworkDenialReason;
    sessionCheckUnavailable?: { retryAfterSeconds: number | null };
  }
) {
  console.warn(`AUTH-FAIL ${status} (${kiloUserId}): ${error}`);
  const retryAfterSeconds = options?.sessionCheckUnavailable?.retryAfterSeconds;
  return {
    user: null,
    authFailedResponse: NextResponse.json(
      options?.stepUp ? { ...failureResult(error), stepUp: options.stepUp } : failureResult(error),
      {
        status,
        ...(typeof retryAfterSeconds === 'number' && {
          headers: { 'Retry-After': String(retryAfterSeconds) },
        }),
      }
    ),
    credentialsRejected: options?.credentialsRejected ?? false,
    authorizationRefused: options?.authorizationRefused ?? false,
    refusalReason: options?.refusalReason,
    ...(options?.refusedAccount && { refusedAccount: options.refusedAccount }),
    internalApiUse: options?.internalApiUse,
    tokenSource: options?.tokenSource,
    cloudAgentAuthority: options?.cloudAgentAuthority,
    ...(options?.rejectionReason && { rejectionReason: options.rejectionReason }),
    ...(options?.adminNetworkDenial && { adminNetworkDenial: options.adminNetworkDenial }),
    ...(options?.stepUp && { stepUp: options.stepUp, stepUpUserId: kiloUserId }),
    ...(options?.sessionCheckUnavailable && {
      sessionCheckUnavailable: options.sessionCheckUnavailable,
    }),
  };
}

type UserAuthorizationRequest = {
  kiloUserId: string;
  user: User | undefined;
  opts: RequiredPermissions;
  isNewUser?: boolean;
  organizationId?: Organization['id'];
  /**
   * Verified organization context when `organizationId` is omitted to defer the route's membership
   * read (`organizationMembership === 'route'`). Managed service accounts still validate active
   * status against it.
   */
  serviceAccountOrganizationId?: Organization['id'];
  internalApiUse?: boolean;
  fromDb?: typeof db;
  /** The admission read for the domain blacklist; the legacy bearer path pins it to the primary. */
  blacklistDb?: typeof db;
  botId?: string;
  tokenSource?: string;
  deviceSessionId?: string;
  deviceSessionCheck?: 'cached' | 'primary';
  cloudAgentAuthority?: CloudAgentAuthority;
  /** True only for a token whose runtime claim the Cloud Agent runtime proxy attested. */
  cloudAgentRuntimeProxied?: boolean;
  /** A UTS path: refusal logs keep their fixed reason and name no account. */
  anonymousTelemetry?: true;
  webSession?: {
    id?: string;
    pepper?: string | null;
    authenticatedAt?: number;
    authTimeFromStepUp?: boolean;
    ssoSourceOrganizationId?: string;
    /** A legacy NextAuth credential (scoped bridge or bare cookie), not a UTS browser session. */
    legacy?: boolean;
  };
};

async function readServiceAccountOrganizationAccess(
  fromDb: typeof db,
  { kiloUserId, organizationId }: { kiloUserId: string; organizationId: string }
) {
  const [row] = await fromDb
    .select({
      membershipId: organization_memberships.id,
      status: organization_service_accounts.status,
    })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, kiloUserId)
      )
    )
    .leftJoin(
      organization_service_accounts,
      and(
        eq(organization_service_accounts.organization_id, organizations.id),
        eq(organization_service_accounts.kilo_user_id, kiloUserId),
        isNull(organization_service_accounts.deleted_at)
      )
    )
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  return {
    membershipId: row?.membershipId ?? null,
    status: row?.status ?? null,
  };
}

async function validateUserAuthorization({
  kiloUserId,
  user,
  opts,
  isNewUser,
  organizationId,
  serviceAccountOrganizationId,
  internalApiUse,
  fromDb = db,
  blacklistDb,
  botId,
  tokenSource,
  deviceSessionId,
  deviceSessionCheck,
  cloudAgentAuthority,
  cloudAgentRuntimeProxied,
  webSession,
  anonymousTelemetry,
}: UserAuthorizationRequest): Promise<GetAuthResponse> {
  const loggedUserId = anonymousTelemetry ? '?' : kiloUserId;
  if (!user) {
    return authError(401, 'User not found', loggedUserId, {
      internalApiUse,
      tokenSource,
      cloudAgentAuthority,
    });
  }
  const refusedAccount = { id: user.id, email: user.google_user_email ?? null };

  // The self-cleanup admission covers only the account refusals below, so every
  // other gate — including `adminOnly` — still runs for a cleanup request.
  if (!opts.allowRefusedAccountSelfCleanup) {
    if (
      await isUserBlacklistedByDomain(
        user,
        blacklistDb ?? (webSession === undefined ? readDb : fromDb)
      )
    ) {
      return authError(403, 'Access denied (R0)', loggedUserId, {
        authorizationRefused: true,
        refusalReason: 'email_domain_blocked',
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }

    if (!opts.DANGEROUS_allowBlockedUsers && isBlockedAccount(user)) {
      return authError(403, 'Access denied (R1)', loggedUserId, {
        authorizationRefused: true,
        refusalReason: 'account_blocked',
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
  }

  // Legacy NextAuth sessions (scoped bridge and bare cookie) answer to the
  // account domain's live SSO authority: a session minted before SSO was
  // required, or through another authority, does not survive the policy
  // change. Non-SSO domains admit every legacy session, and Gmail stays
  // exempt as at sign-in. UTS browser sessions already pass this decision at
  // admission and do not set `legacy`.
  if (webSession?.legacy === true) {
    const domain = getLowerDomainFromEmail(user.google_user_email);
    if (domain && domain !== 'gmail.com') {
      let authority: SsoDomainAuthority;
      try {
        authority = await resolveSsoAuthorityForDomain(domain);
      } catch {
        return authError(503, 'Access denied (sso_policy_unavailable)', loggedUserId, {
          authorizationRefused: true,
          refusedAccount,
          sessionCheckUnavailable: { retryAfterSeconds: null },
          internalApiUse,
          tokenSource,
          cloudAgentAuthority,
        });
      }
      if (
        authority.status !== 'not_required' &&
        (authority.status !== 'required' ||
          webSession.ssoSourceOrganizationId !== authority.sourceOrganizationId)
      ) {
        return authError(403, 'Access denied (sso_required)', loggedUserId, {
          authorizationRefused: true,
          refusedAccount,
          internalApiUse,
          tokenSource,
          cloudAgentAuthority,
        });
      }
    }
  }

  if (opts.adminOnly && !user.is_admin) {
    return authError(403, 'Access denied (nonadmin)', loggedUserId, {
      authorizationRefused: true,
      refusedAccount,
      internalApiUse,
      tokenSource,
      cloudAgentAuthority,
    });
  }

  // A credential bound to a device session is only valid while that session is
  // active. The answer is cached per instance for
  // `DEVICE_SESSION_CACHE_TTL_MS`, which is the window in which a revocation
  // written by another instance takes effect here; a revocation on this
  // instance invalidates its entry. See `lib/auth/device-session-cache`.
  // This path refuses with the rejected-credential flag: the caller presented a
  // credential that no longer works, so the refusal must not degrade into an
  // anonymous request.
  if (deviceSessionId !== undefined) {
    const session = await checkDeviceSession(deviceSessionId, kiloUserId, {
      read: deviceSessionCheck ?? 'cached',
      refusal: 'rejected-credential',
    });
    if (!session.accepted) {
      return authError(401, DEVICE_SESSION_INACTIVE_MESSAGE, loggedUserId, {
        credentialsRejected: session.credentialsRejected,
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
  }

  if (isServiceAccountUserId(kiloUserId)) {
    if (!user.is_bot) {
      return authError(403, 'Access denied (service_account_suspended)', loggedUserId, {
        authorizationRefused: true,
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
    const targetOrganizationId = organizationId ?? serviceAccountOrganizationId;
    if (targetOrganizationId === undefined) {
      return authError(403, 'Access denied (service_account_org_required)', loggedUserId, {
        authorizationRefused: true,
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
    const uuidResult = uuid.safeParse(targetOrganizationId);
    if (!uuidResult.success) {
      return authError(400, 'Invalid organization ID format', loggedUserId, {
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
        ...(targetOrganizationId === '' && { rejectionReason: 'empty_organization_context' }),
      });
    }
    const saAccess = await readServiceAccountOrganizationAccess(fromDb, {
      kiloUserId,
      organizationId: targetOrganizationId,
    });
    if (saAccess.membershipId === null) {
      return authError(403, 'Access denied (not a member of the organization)', loggedUserId, {
        authorizationRefused: true,
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
    if (saAccess.status !== 'active') {
      return authError(403, 'Access denied (service_account_suspended)', loggedUserId, {
        authorizationRefused: true,
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
  } else if (organizationId !== undefined) {
    const uuidResult = uuid.safeParse(organizationId);
    if (!uuidResult.success) {
      return authError(400, 'Invalid organization ID format', loggedUserId, {
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
        ...(organizationId === '' && { rejectionReason: 'empty_organization_context' }),
      });
    }
    // An organization context resolves through the effective-membership rule:
    // the caller holds a direct membership in the live organization, or a
    // permitted role (owner, admin, billing_manager) on its live parent
    // organization. The balance and member-allowance rules are separate and do
    // not follow inheritance. A route that opts into `organizationMembership:
    // 'route'` reads membership itself in the query that serves its data.
    if (
      opts.organizationMembership !== 'route' &&
      !(await hasEffectiveOrganizationAccess(fromDb, { kiloUserId, organizationId }))
    ) {
      return authError(403, 'Access denied (not a member of the organization)', loggedUserId, {
        authorizationRefused: true,
        refusedAccount,
        internalApiUse,
        tokenSource,
        cloudAgentAuthority,
      });
    }
  }

  return {
    user,
    authFailedResponse: null,
    isNewUser,
    organizationId,
    internalApiUse,
    botId,
    tokenSource,
    deviceSessionId,
    cloudAgentAuthority,
    cloudAgentRuntimeProxied,
    webSessionId: webSession?.id,
    webSessionPepper: webSession?.pepper,
    authenticatedAt: webSession?.authenticatedAt,
    authTimeFromStepUp: webSession?.authTimeFromStepUp,
    ssoSourceOrganizationId: webSession?.ssoSourceOrganizationId,
  };
}

/**
 * Read a session from the primary: a session created moments ago must
 * authenticate its first request, which a lagging replica would refuse.
 */
async function readActiveDeviceSession(
  deviceSessionId: string,
  kiloUserId: string
): Promise<boolean> {
  const session = await db.query.device_sessions.findFirst({
    where: liveDeviceSessionCondition({ deviceSessionId, userId: kiloUserId }),
    columns: { id: true },
  });
  return session !== undefined;
}

const DEVICE_SESSION_INACTIVE_MESSAGE = 'Device session is no longer active';

/**
 * The one rule for whether a device session named by a credential may still
 * authenticate. A malformed id is never an active session. The two deliberate
 * differences between the call sites are parameters: `read` selects an
 * immediate primary read or the per-instance cached answer, and `refusal`
 * selects whether the caller must treat its credential as rejected.
 */
async function checkDeviceSession(
  deviceSessionId: string,
  kiloUserId: string,
  options: { read: 'primary' | 'cached'; refusal: 'rejected-credential' | 'plain' }
): Promise<{ accepted: true } | { accepted: false; credentialsRejected: boolean }> {
  const active = uuid.safeParse(deviceSessionId).success
    ? options.read === 'primary'
      ? await readActiveDeviceSession(deviceSessionId, kiloUserId)
      : await isDeviceSessionActive(deviceSessionId, kiloUserId, () =>
          readActiveDeviceSession(deviceSessionId, kiloUserId)
        )
    : false;
  if (active) return { accepted: true };
  return { accepted: false, credentialsRejected: options.refusal === 'rejected-credential' };
}

export const uuidSchema = z.uuid();
const uuid = uuidSchema;

/**
 * An organization id in its canonical (lowercase) UUID spelling, or the value unchanged when it is
 * not a UUID, so a malformed id still matches no organization and fails closed.
 */
function canonicalOrganizationId(value: string): string {
  return uuid.safeParse(value).success ? value.toLowerCase() : value;
}

// Namespace UUID for generating UUIDs from legacy user IDs
const USER_UUID_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'; // DNS namespace UUID

export function getUserUUID(user: User): string {
  if (uuid.safeParse(user.id).success) {
    return user.id;
  } else {
    return uuidv5(user.id, USER_UUID_NAMESPACE);
  }
}

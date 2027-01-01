import 'server-only';

import { createHash, timingSafeEqual } from 'node:crypto';
import type { User } from '@kilocode/db/schema';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';
import { and, eq, isNull } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { decodeJwt } from 'jose';
import { waitUntil } from '@vercel/functions';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { headers as nextHeaders } from 'next/headers';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  CLOUD_AGENT_NEXT_AUDIENCE,
  KILO_API_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  AI_ATTRIBUTION_AUDIENCE,
  BFF_ATTRIBUTION_RESOURCE_SCOPES,
  BFF_ORG_RESOURCE_SCOPES,
  BFF_PERSONAL_RESOURCE_SCOPES,
  bffAttributionResourceScopes,
  isInteractiveUserUtsGrant,
  resourceOriginOf,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserSessionReadEpoch,
  isLiveRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  buildModernKiloTokenPayload,
  classifyKiloDelegationCredential,
  isVerifiedKiloBearerContext,
  verifyKiloTokenForPolicy,
  type KiloDelegationCredentialFailureReason,
  type ModernKiloTokenClaims,
  type VerifiedKiloBearerContext,
} from '@kilocode/worker-utils/kilo-token-policy';
import { ssoOrganizationIdSchema } from '@kilocode/worker-utils/kilo-token';
import type { RuntimeAdmission } from '@kilocode/worker-utils/runtime-authorization-contract';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  getUserFromSessionForCredentialIssuance,
  isVerifiedCloudAgentBearerAuth,
  type VerifiedCloudAgentBearerAuth,
} from '@kilocode/web-shared/lib/user/server';
import { resolveRequestSsoPolicy } from '@/lib/organizations/request-sso-policy';

const ONE_HOUR_SECONDS = 60 * 60;
export type OrgResourceScope =
  | (typeof BFF_ORG_RESOURCE_SCOPES)[number]
  | (typeof BFF_ATTRIBUTION_RESOURCE_SCOPES)[number];

/**
 * The route advertises attribution scopes only when the receiver's origin is registered.
 */
export function orgResourceScopes(
  environment: UtsEnvironment | null = existingBrowserSessionSetup()?.environment ?? null
): readonly OrgResourceScope[] {
  const attribution = bffAttributionResourceScopes(
    environment !== null && resourceOriginOf(environment, AI_ATTRIBUTION_AUDIENCE) !== null
  );
  return attribution.length === 0
    ? BFF_ORG_RESOURCE_SCOPES
    : [...BFF_ORG_RESOURCE_SCOPES, ...BFF_ATTRIBUTION_RESOURCE_SCOPES];
}

export function isOrgResourceScope(value: unknown): value is OrgResourceScope {
  return typeof value === 'string' && orgResourceScopes().some(scope => scope === value);
}

/**
 * A literal set, so a registry addition cannot silently widen what the personal route issues. The
 * list lives in the contracts package so the issuer's policy test can read the same one.
 */
export const PERSONAL_RESOURCE_SCOPES = BFF_PERSONAL_RESOURCE_SCOPES;
export type PersonalResourceScope = (typeof BFF_PERSONAL_RESOURCE_SCOPES)[number];
const PERSONAL_RESOURCE_SCOPE_SET: ReadonlySet<string> = new Set(BFF_PERSONAL_RESOURCE_SCOPES);

export function isPersonalResourceScope(value: unknown): value is PersonalResourceScope {
  return typeof value === 'string' && PERSONAL_RESOURCE_SCOPE_SET.has(value);
}

export type ControlResource = 'cloud-agent-next';
type CredentialKind = 'human-api' | 'device-access';

export type ResourceDelegationAuthority = {
  user: User;
  credentialKind: CredentialKind;
  expiresAt?: number;
  organizationId?: string;
  /** Verified WorkOS organization attested by a live UTS browser session. */
  ssoOrganizationId?: string;
  audience?: string | string[];
  tokenSource?: string;
  deviceSessionId?: string;
  runtimeAdmission: RuntimeAdmission;
};

export class TypedResourceDelegationError extends TRPCError {
  constructor(
    public readonly status: 401 | 403 | 503,
    public readonly delegationCode: 'UNAUTHORIZED' | 'FORBIDDEN' | 'MIGRATION_UNAVAILABLE',
    message: string
  ) {
    super({
      code: status === 401 ? 'UNAUTHORIZED' : status === 503 ? 'SERVICE_UNAVAILABLE' : 'FORBIDDEN',
      message,
    });
  }
}

function unauthorized(message = 'Unauthorized resource delegation request'): never {
  throw new TypedResourceDelegationError(401, 'UNAUTHORIZED', message);
}

function forbidden(message: string): never {
  throw new TypedResourceDelegationError(403, 'FORBIDDEN', message);
}

export type CreateControlTokenOptions = {
  headers?: Headers;
  organizationId?: string;
  tokenSource?: string;
  expiresIn?: number;
  extra?: {
    botId?: string;
    createdOnPlatform?: string;
  };
  /** A credential context already verified for this request; unbranded values are ignored. */
  verifiedBearer?: VerifiedKiloBearerContext;
  /**
   * A Cloud Agent bearer proof already verified for this request (primary user and direct
   * organization membership included); unbranded or mismatched values are ignored.
   */
  verifiedCloudAgentAuth?: VerifiedCloudAgentBearerAuth;
};

function tokenFromHeaders(requestHeaders: Headers): string | null {
  return extractBearerToken(requestHeaders.get('authorization'));
}

type VerifiedContext = VerifiedKiloBearerContext;

/**
 * Returns the branded proof only when it belongs to this expected user and the exact bearer
 * presented on this request. Anything else falls back to full verification and primary reads.
 */
function matchingVerifiedCloudAgentAuth(
  auth: VerifiedCloudAgentBearerAuth,
  presentedBearer: string,
  expectedUserId: string
): VerifiedCloudAgentBearerAuth | undefined {
  if (
    auth.user.id !== expectedUserId ||
    isBlockedAccount(auth.user) ||
    !isVerifiedKiloBearerContext(auth.verifiedBearer as VerifiedContext) ||
    !bearerBoundToUser(
      auth.verifiedBearer as VerifiedContext,
      auth.user.id,
      auth.user.api_token_pepper
    )
  ) {
    return undefined;
  }
  const expectedDigest = Buffer.from(auth.bearerDigest, 'hex');
  const presentedDigest = createHash('sha256').update(presentedBearer).digest();
  if (
    expectedDigest.length !== presentedDigest.length ||
    !timingSafeEqual(expectedDigest, presentedDigest)
  ) {
    return undefined;
  }
  return auth;
}

/**
 * Verifies a bearer under the one claim policy the delegation entry points accept. Callers own the
 * failure policy: some return false, some throw unauthorized(), some rethrow.
 */
async function verifyApiBearer(bearer: string): Promise<VerifiedContext> {
  return await verifyKiloTokenForPolicy(bearer, await readNextAuthSecret(), {
    audience: KILO_API_AUDIENCE,
    mode: 'allow-legacy',
  });
}

/**
 * The fields a delegated bearer must match. The user id and the pepper come from separate arguments
 * because one caller compares the id it was given with the pepper of the freshly loaded user row.
 */
function bearerBoundToUser(
  verified: VerifiedContext,
  userId: string,
  apiTokenPepper: string | null
): boolean {
  return (
    verified.userId === userId &&
    verified.claims.env === process.env.NODE_ENV &&
    verified.claims.apiTokenPepper === apiTokenPepper
  );
}

function userAdmission(user: Pick<User, 'id' | 'api_token_pepper'>): RuntimeAdmission {
  return {
    source: 'user',
    authorizationUserId: user.id,
    authorizationPepper: user.api_token_pepper,
  };
}

function clampLifetimeSeconds(args: {
  requested?: number;
  cap: number;
  authorityExpiresAt?: number;
  now: number;
}): number {
  const requested = args.requested ?? args.cap;
  const expiresIn = Math.min(
    requested,
    args.cap,
    args.authorityExpiresAt ? args.authorityExpiresAt - args.now : requested
  );
  if (expiresIn <= 0) unauthorized('Resource delegation authority has expired');
  return expiresIn;
}

async function signModernPayload(payload: ModernKiloTokenClaims): Promise<string> {
  return jwt.sign(payload, await readNextAuthSecret(), {
    algorithm: 'HS256',
  });
}

function rejectDelegationCredential(reason: KiloDelegationCredentialFailureReason): never {
  if (reason === 'unsupported_purpose' || reason === 'not_exchangeable') {
    forbidden('Delegated credentials cannot mint resource control tokens');
  }
  if (reason === 'unsupported_legacy') {
    forbidden('Unsupported legacy credential context');
  }
  unauthorized();
}

async function currentUser(expectedUser: User): Promise<User> {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, expectedUser.id),
  });
  if (!user || isBlockedAccount(user)) unauthorized();
  return user;
}

async function assertActiveDeviceSession(id: string, userId: string): Promise<void> {
  const session = await db.query.device_sessions.findFirst({
    where: liveDeviceSessionCondition({ deviceSessionId: id, userId }),
  });
  if (!session) unauthorized();
}

async function assertCurrentOrganizationMembership(
  userId: string,
  organizationId?: string
): Promise<void> {
  if (!organizationId) return;
  const canonicalOrganizationId = organizationId.toLowerCase();
  const membership = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        eq(organization_memberships.organization_id, canonicalOrganizationId),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  if (!membership[0]) unauthorized();
}

async function resolveOrganizationSsoPolicyOrUnavailable(
  organizationId: string,
  headers?: Headers
): Promise<EffectiveOrganizationSsoPolicy> {
  try {
    return await resolveRequestSsoPolicy(organizationId.toLowerCase(), headers);
  } catch {
    throw new TypedResourceDelegationError(
      503,
      'MIGRATION_UNAVAILABLE',
      'Organization SSO policy is unavailable'
    );
  }
}

async function assertNonSsoOrganization(organizationId?: string, headers?: Headers): Promise<void> {
  if (!organizationId) return;
  const policy = await resolveOrganizationSsoPolicyOrUnavailable(organizationId, headers);
  if (policy.status !== 'not_required') {
    forbidden('This organization requires SSO sign-in');
  }
}

export async function getResourceDelegationAuthority(
  expectedUser: User,
  options?: { headers?: Headers; organizationId?: string }
): Promise<ResourceDelegationAuthority> {
  const requestHeaders = options?.headers ?? (await nextHeaders());
  return await resolveResourceDelegationAuthority(expectedUser, requestHeaders, options);
}

async function resolveResourceDelegationAuthority(
  expectedUser: User,
  requestHeaders: Headers,
  options: { organizationId?: string } | undefined,
  preverified?: {
    verifiedBearer?: VerifiedContext;
    verifiedCloudAgentAuth?: VerifiedCloudAgentBearerAuth;
  }
): Promise<ResourceDelegationAuthority> {
  const bearer = tokenFromHeaders(requestHeaders);
  const authorizationPresent = requestHeaders.has('authorization');
  const preverifiedContext = preverified?.verifiedBearer;
  const trustedContext =
    preverifiedContext !== undefined && isVerifiedKiloBearerContext(preverifiedContext)
      ? preverifiedContext
      : undefined;

  if (!bearer) {
    if (authorizationPresent) {
      unauthorized();
    }
    const policyPromise =
      options?.organizationId !== undefined
        ? resolveOrganizationSsoPolicyOrUnavailable(options.organizationId, requestHeaders)
        : Promise.resolve<EffectiveOrganizationSsoPolicy | null>(null);
    const [membershipResult, sessionResult, policyResult] = await Promise.allSettled([
      assertCurrentOrganizationMembership(expectedUser.id, options?.organizationId),
      getUserFromSessionForCredentialIssuance({ requestHeaders }),
      policyPromise,
    ]);
    if (membershipResult.status === 'rejected') throw membershipResult.reason;
    if (sessionResult.status === 'rejected') throw sessionResult.reason;
    const session = sessionResult.value;
    if (session.sessionCheckUnavailable) {
      throw new TypedResourceDelegationError(
        503,
        'MIGRATION_UNAVAILABLE',
        'Browser session could not be verified'
      );
    }
    if (!session.user || session.user.id !== expectedUser.id || isBlockedAccount(session.user)) {
      unauthorized();
    }
    const user = session.user;
    // Only a live UTS browser session carries verified WorkOS organization provenance:
    // legacy NextAuth cookies hold only the Kilo UUID, which survives an IdP replacement.
    const parsedBrowserSsoOrg =
      session.browserSessionFamily === 'uts'
        ? ssoOrganizationIdSchema.safeParse(session.browserSessionSsoOrganization)
        : undefined;
    const browserSessionSsoOrganization = parsedBrowserSsoOrg?.success
      ? parsedBrowserSsoOrg.data
      : undefined;
    if (options?.organizationId !== undefined) {
      if (policyResult.status === 'rejected') throw policyResult.reason;
      const policy = policyResult.value as EffectiveOrganizationSsoPolicy;
      const browserSso =
        browserSessionSsoOrganization !== undefined
          ? { workosOrganizationId: browserSessionSsoOrganization }
          : {};
      if (!admitsSsoPolicy(policy, browserSsoProof(browserSso))) {
        forbidden('This organization requires SSO sign-in');
      }
    }
    return {
      user,
      credentialKind: 'human-api',
      ...(browserSessionSsoOrganization !== undefined && {
        ssoOrganizationId: browserSessionSsoOrganization,
      }),
      runtimeAdmission: userAdmission(user),
    };
  }

  let verified: VerifiedContext;
  if (trustedContext) {
    verified = trustedContext;
  } else {
    try {
      verified = await verifyApiBearer(bearer);
    } catch {
      unauthorized();
    }
  }
  if (verified.userId !== expectedUser.id) unauthorized();
  const claims = verified.claims;

  let staticFailure: TypedResourceDelegationError | undefined;
  let deviceSessionIdToCheck: string | undefined;
  let requireSsoPolicy = true;
  let credentialKind: CredentialKind = 'human-api';
  try {
    const classification = classifyKiloDelegationCredential(verified);
    if (!classification.eligible) {
      rejectDelegationCredential(classification.reason);
    }
    credentialKind = classification.credentialKind;
    deviceSessionIdToCheck = classification.deviceSessionId;
  } catch (error) {
    if (!(error instanceof TypedResourceDelegationError)) throw error;
    staticFailure = error;
    deviceSessionIdToCheck = undefined;
    requireSsoPolicy = false;
  }

  const presentedCloudAgentAuth = preverified?.verifiedCloudAgentAuth;
  const reusableCloudAgentAuth =
    presentedCloudAgentAuth === undefined
      ? undefined
      : matchingVerifiedCloudAgentAuth(presentedCloudAgentAuth, bearer, expectedUser.id);
  const reuseProof =
    reusableCloudAgentAuth !== undefined &&
    verified === (reusableCloudAgentAuth.verifiedBearer as VerifiedContext)
      ? reusableCloudAgentAuth
      : undefined;
  const reusedUser =
    reuseProof !== undefined &&
    bearerBoundToUser(verified, expectedUser.id, reuseProof.user.api_token_pepper)
      ? reuseProof.user
      : undefined;
  const skipDeviceSessionRead =
    reuseProof !== undefined &&
    reuseProof.verifiedDeviceSessionId === (deviceSessionIdToCheck ?? null);
  const [userResult, membershipResult, deviceSessionResult, ssoResult] = await Promise.allSettled([
    reusedUser === undefined ? currentUser(expectedUser) : Promise.resolve(reusedUser),
    assertCurrentOrganizationMembership(expectedUser.id, options?.organizationId),
    deviceSessionIdToCheck && !skipDeviceSessionRead
      ? assertActiveDeviceSession(deviceSessionIdToCheck, expectedUser.id)
      : Promise.resolve(),
    requireSsoPolicy
      ? assertNonSsoOrganization(options?.organizationId, requestHeaders)
      : Promise.resolve(),
  ]);
  if (userResult.status === 'rejected') throw userResult.reason;
  if (membershipResult.status === 'rejected') throw membershipResult.reason;
  const user = userResult.value;
  if (
    isBlockedAccount(user) ||
    !bearerBoundToUser(verified, expectedUser.id, user.api_token_pepper)
  ) {
    unauthorized();
  }
  if (staticFailure) throw staticFailure;
  if (deviceSessionResult.status === 'rejected') throw deviceSessionResult.reason;
  if (ssoResult.status === 'rejected') throw ssoResult.reason;

  if (claims.tokenPurpose !== undefined) {
    return {
      user,
      credentialKind,
      expiresAt: claims.exp,
      organizationId: claims.organizationId,
      audience: KILO_API_AUDIENCE,
      tokenSource: claims.tokenSource,
      deviceSessionId: claims.deviceSessionId,
      runtimeAdmission: userAdmission(user),
    };
  }
  // Legacy HS256 bearers carry no verified SSO provenance.
  return {
    user,
    credentialKind,
    expiresAt: claims.exp,
    deviceSessionId: claims.deviceSessionId,
    runtimeAdmission: userAdmission(user),
  };
}

async function createModernControlToken(
  authority: ResourceDelegationAuthority,
  options?: CreateControlTokenOptions
): Promise<{ token: string; expiresAt: string; user: User; tokenSource?: string }> {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = clampLifetimeSeconds({
    requested: options?.expiresIn,
    cap: ONE_HOUR_SECONDS,
    authorityExpiresAt: authority.expiresAt,
    now,
  });
  const payload = buildModernKiloTokenPayload({
    userId: authority.user.id,
    pepper: authority.user.api_token_pepper,
    env: process.env.NODE_ENV,
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    issuedAt: now,
    expiresAt: now + expiresIn,
    tokenPurpose: authority.credentialKind,
    credentialExchange: false,
    extra: {
      organizationId: (options?.organizationId ?? authority.organizationId)?.toLowerCase(),
      ...(authority.ssoOrganizationId !== undefined && {
        ssoOrganizationId: authority.ssoOrganizationId,
      }),
      tokenSource: options?.tokenSource ?? authority.tokenSource,
      deviceSessionId: authority.deviceSessionId,
      botId: options?.extra?.botId,
      createdOnPlatform: options?.extra?.createdOnPlatform,
      runtimeAdmission: authority.runtimeAdmission,
    },
  });
  const token = await signModernPayload(payload);
  return {
    token,
    expiresAt: new Date((now + expiresIn) * 1000).toISOString(),
    user: authority.user,
    tokenSource: options?.tokenSource ?? authority.tokenSource,
  };
}

const VERIFIED_BROWSER_READ_TOKEN_SECONDS = 60;

export type VerifiedBrowserReadContext = Pick<
  TRPCContext,
  | 'user'
  | 'headersList'
  | 'credential'
  | 'scopedUtsBrowserSession'
  | 'utsBrowserSession'
  | 'utsBrowserSessionReadEpoch'
  | 'webSessionId'
  | 'cloudAgentAuthority'
>;

/**
 * A 60-second personal control token minted from the scoped UTS browser session this request's
 * tRPC context already verified (authority row, pepper binding, primary user row), so a hot
 * personal read skips a second issuer read. Returns null for any other request; the caller then
 * takes the fresh path. Server-only: callers use it for read-only Worker calls and never return it.
 *
 * Accepted revocation window: only the three personal reads (`getWorktreeChanges`,
 * `getBackgroundActivity`, `getAgentBoard`) use this token, and only for a scoped UTS session.
 * The authority row, pepper binding and primary user and block state are checked on every
 * request, and a same-isolate invalidation advances `browserSessionReadEpoch()`. An issuer-side
 * end or hold made from another isolate follows the `BROWSER_SESSION_READ_REUSE_MS` (30 s) /
 * `BROWSER_SESSION_READ_STALE_MAX_AGE_MS` (60 s) window every other context-authenticated tRPC
 * read already has, within the 60 s revocation target. Mutations, organization routes, REST mint
 * routes and unscoped callers keep `freshIssuerRead: true`.
 */
export async function createVerifiedBrowserReadControlToken(
  ctx: VerifiedBrowserReadContext
): Promise<string | null> {
  const { headersList, utsBrowserSession: session } = ctx;
  if (
    !headersList ||
    headersList.has('authorization') ||
    ctx.credential !== 'uts_session' ||
    ctx.scopedUtsBrowserSession !== true ||
    !isLiveRequestSession(session) ||
    ctx.utsBrowserSessionReadEpoch !== browserSessionReadEpoch() ||
    !ctx.webSessionId ||
    ctx.cloudAgentAuthority !== undefined ||
    isBlockedAccount(ctx.user)
  ) {
    return null;
  }
  const parsedSessionSsoOrg =
    session.sso !== null ? ssoOrganizationIdSchema.safeParse(session.sso.organization) : undefined;
  const ssoOrganizationId = parsedSessionSsoOrg?.success ? parsedSessionSsoOrg.data : undefined;
  const { token } = await createModernControlToken(
    {
      user: ctx.user,
      credentialKind: 'human-api',
      expiresAt: session.expiresAt,
      ...(ssoOrganizationId !== undefined && { ssoOrganizationId }),
      runtimeAdmission: userAdmission(ctx.user),
    },
    { expiresIn: VERIFIED_BROWSER_READ_TOKEN_SECONDS, tokenSource: 'cloud-agent' }
  );
  return token;
}

/** The claim this forwarding reads before it verifies: the one Cloud Agent scope it expects. It
 * selects the verification's expectation; a forged value fails that verification. */
const utsControlClaimsSchema = z.object({
  scope: z.enum([
    KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
  ]),
});

/**
 * Forward the caller's verified `kilo-api` Cloud Agent bearer to the Worker. The Worker admits
 * exactly one Cloud Agent session scope per operation, so this credential is already the
 * operation- and organization-bound control token; Web no longer mints one. The caller's token is
 * verified here first (session-bound, same account), and a personal token may act for a target
 * organization only through a real membership. A signed organization must equal that target.
 */
async function forwardUtsControlToken(
  user: User,
  bearer: string,
  options?: CreateControlTokenOptions
): Promise<{ token: string; expiresAt: string; user: User; tokenSource?: string }> {
  let presented: z.infer<typeof utsControlClaimsSchema>;
  try {
    const parsed = utsControlClaimsSchema.safeParse(decodeJwt(bearer));
    if (!parsed.success) unauthorized();
    presented = parsed.data;
  } catch {
    unauthorized();
  }

  const transport = await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport');
  const state = transport.kiloApiUserVerifier();
  if (state.status !== 'ready') {
    throw new TypedResourceDelegationError(
      503,
      'MIGRATION_UNAVAILABLE',
      'UTS verification is unavailable'
    );
  }
  // The organization is not a gate requirement here: a personal grant reaches an organization's
  // session through the checks below, and a signed organization is compared with the target.
  const verified = await transport.verifyKiloApiUtsBearer(
    state.verifier,
    `Bearer ${bearer}`,
    { scope: presented.scope, requiresSession: true },
    waitUntil,
    // This forwarding verifies a session-bound access token; it holds no request address, and
    // a PAT is refused on this session-required path either way.
    null
  );
  if (!verified.ok) {
    if (verified.status === 401 || verified.status === 400) unauthorized();
    if (verified.status === 403) {
      forbidden('Cloud Agent authority cannot broaden its organization');
    }
    throw new TypedResourceDelegationError(
      503,
      'MIGRATION_UNAVAILABLE',
      'UTS verification is unavailable'
    );
  }
  if (verified.credential !== 'access_token' || verified.caller.kind !== 'user') unauthorized();
  if (verified.caller.subject !== user.id) unauthorized();

  const tokenOrganizationId = verified.caller.org?.toLowerCase();
  const targetOrganizationId = options?.organizationId?.toLowerCase();
  if (tokenOrganizationId !== undefined && tokenOrganizationId !== targetOrganizationId) {
    forbidden('Cloud Agent authority cannot broaden its resource or organization');
  }
  if (targetOrganizationId !== undefined) {
    const policyApplies =
      tokenOrganizationId === undefined ||
      (verified.caller.actor === null && isInteractiveUserUtsGrant(verified.claims));
    // The extension and mobile hold personal grants. A server-named organization (a session row)
    // is reachable only through a current membership, never a client header.
    const [membershipResult, policyResult] = await Promise.allSettled([
      assertCurrentOrganizationMembership(user.id, targetOrganizationId),
      policyApplies
        ? resolveOrganizationSsoPolicyOrUnavailable(targetOrganizationId)
        : Promise.resolve<EffectiveOrganizationSsoPolicy | null>(null),
    ]);
    if (membershipResult.status === 'rejected') throw membershipResult.reason;
    if (policyResult.status === 'rejected') throw policyResult.reason;
    const policy = policyResult.value;
    if (
      policy !== null &&
      !admitsSsoPolicy(
        policy,
        interactiveSsoProof({
          amr: verified.claims.amr,
          tokenOrganizationId,
          workosOrganizationId: verified.claims.sso_org,
        })
      )
    ) {
      forbidden('This organization requires SSO sign-in');
    }
  }
  return {
    token: bearer,
    expiresAt: new Date(verified.claims.exp * 1000).toISOString(),
    user,
    tokenSource: options?.tokenSource ?? 'uts',
  };
}

export async function createControlTokenForRequest(
  user: User,
  resource: ControlResource,
  options?: CreateControlTokenOptions
): Promise<{ token: string; expiresAt: string; user: User; tokenSource?: string }> {
  const requestHeaders = options?.headers ?? (await nextHeaders());
  const bearer = tokenFromHeaders(requestHeaders);
  const optionContext = options?.verifiedBearer;
  const suppliedVerifiedContext =
    optionContext !== undefined && isVerifiedKiloBearerContext(optionContext)
      ? optionContext
      : undefined;
  let verifiedForAuthority: VerifiedContext | undefined;
  let reusedCloudAgentAuth: VerifiedCloudAgentBearerAuth | undefined;
  if (bearer) {
    // A UTS caller never reaches the legacy verifier and never mints a legacy API token.
    if (kiloApiBearerFamily(bearer) === 'uts') {
      return await forwardUtsControlToken(user, bearer, options);
    }
    const optionCloudAgentAuth = options?.verifiedCloudAgentAuth;
    const suppliedCloudAgentAuth =
      optionCloudAgentAuth !== undefined && isVerifiedCloudAgentBearerAuth(optionCloudAgentAuth)
        ? optionCloudAgentAuth
        : undefined;
    const matchingCloudAgentAuth =
      suppliedCloudAgentAuth === undefined
        ? undefined
        : matchingVerifiedCloudAgentAuth(suppliedCloudAgentAuth, bearer, user.id);
    let verified: VerifiedContext;
    if (matchingCloudAgentAuth !== undefined) {
      verified = matchingCloudAgentAuth.verifiedBearer as VerifiedContext;
      reusedCloudAgentAuth = matchingCloudAgentAuth;
    } else if (suppliedVerifiedContext) {
      verified = suppliedVerifiedContext;
    } else {
      try {
        verified = await verifyApiBearer(bearer);
      } catch {
        unauthorized();
      }
    }
    verifiedForAuthority = verified;
    const scope = verified.claims.cloudAgentAuthority;
    if (scope !== undefined) {
      if (
        resource !== 'cloud-agent-next' ||
        (options?.organizationId?.toLowerCase() ?? null) !==
          (scope.organizationId?.toLowerCase() ?? null)
      ) {
        forbidden('Cloud Agent authority cannot broaden its resource or organization');
      }

      let current: User;
      if (
        reusedCloudAgentAuth !== undefined &&
        reusedCloudAgentAuth.directOrganizationId === scope.organizationId
      ) {
        current = reusedCloudAgentAuth.user;
        if (
          isBlockedAccount(current) ||
          !bearerBoundToUser(verified, current.id, current.api_token_pepper)
        ) {
          unauthorized();
        }
      } else {
        const [currentResult, membershipResult] = await Promise.allSettled([
          currentUser(user),
          assertCurrentOrganizationMembership(user.id, scope.organizationId ?? undefined),
        ]);
        if (currentResult.status === 'rejected') throw currentResult.reason;
        current = currentResult.value;
        if (!bearerBoundToUser(verified, current.id, current.api_token_pepper)) {
          unauthorized();
        }
        if (membershipResult.status === 'rejected') throw membershipResult.reason;
      }
      const now = Math.floor(Date.now() / 1000);
      if (verified.claims.exp <= now || scope.expiresAt <= now) {
        unauthorized('Cloud Agent authority has expired');
      }
      const payload = buildModernKiloTokenPayload({
        userId: current.id,
        pepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        audience: CLOUD_AGENT_NEXT_AUDIENCE,
        issuedAt: now,
        expiresAt: verified.claims.exp,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        extra: {
          ...(scope.organizationId === null ? {} : { organizationId: scope.organizationId }),
          cloudAgentAuthority: { ...scope },
        },
      });
      return {
        token: await signModernPayload(payload),
        expiresAt: new Date(verified.claims.exp * 1000).toISOString(),
        user: current,
      };
    }
  }
  const authority = await resolveResourceDelegationAuthority(
    user,
    requestHeaders,
    { organizationId: options?.organizationId },
    {
      verifiedBearer: verifiedForAuthority,
      verifiedCloudAgentAuth: reusedCloudAgentAuth,
    }
  );
  if (authority.organizationId) {
    forbidden('Organization-scoped credentials cannot mint resource control tokens');
  }
  return await createModernControlToken(authority, options);
}

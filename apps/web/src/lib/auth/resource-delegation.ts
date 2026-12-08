import 'server-only';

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
import {
  AI_ATTRIBUTION_AUDIENCE,
  CLOUD_AGENT_NEXT_AUDIENCE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  PAGES_AUDIENCE,
  PAGES_DEV_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  BFF_ATTRIBUTION_RESOURCE_SCOPES,
  BFF_ORG_RESOURCE_SCOPES,
  BFF_PERSONAL_RESOURCE_SCOPES,
  bffAttributionResourceScopes,
  resourceOriginOf,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  buildModernKiloTokenPayload,
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
  type ModernKiloTokenClaims,
  type VerifiedKiloAuthContext,
} from '@kilocode/worker-utils/kilo-token-policy';
import type { RuntimeAdmission } from '@kilocode/worker-utils/runtime-authorization-contract';
import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

const ONE_HOUR_SECONDS = 60 * 60;
/**
 * Lifetimes a device-bound credential may carry: the one-hour access lifetime,
 * the 30-day long-term lifetime, and the five-year lifetime minted before the
 * 30-day cap. All require an active session.
 */
const LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS: readonly number[] = [
  ONE_HOUR_SECONDS,
  TOKEN_EXPIRY.thirtyDays,
  157_680_000,
];

export type DelegableResource = 'api' | 'gateway' | 'attribution' | 'pages' | 'pages-dev';
type PagesResource = Extract<DelegableResource, 'pages' | 'pages-dev'>;
const PAGES_TOKEN_MAX_SECONDS = 5 * 60;

export function isPagesResource(resource: DelegableResource): resource is PagesResource {
  return resource === 'pages' || resource === 'pages-dev';
}

/** The exact organization scopes the organization resource-token route mints (G4-07a). */
export const ORG_RESOURCE_SCOPES = BFF_ORG_RESOURCE_SCOPES;
export type OrgResourceScope =
  | (typeof BFF_ORG_RESOURCE_SCOPES)[number]
  | (typeof BFF_ATTRIBUTION_RESOURCE_SCOPES)[number];

/**
 * The attribution scopes join the route only when its receiver's origin is registered; staging
 * registers none, so it never advertises them.
 */
export function orgResourceScopes(
  environment: UtsEnvironment | null = browserSessionSetup(undefined, undefined, 'existing')
    ?.environment ?? null
): readonly OrgResourceScope[] {
  const attribution = bffAttributionResourceScopes(
    environment !== null && resourceOriginOf(environment, 'ai-attribution') !== null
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
type Resource = DelegableResource | ControlResource;
type CredentialKind = 'human-api' | 'device-access';

export type ResourceDelegationAuthority = {
  user: User;
  credentialKind: CredentialKind;
  expiresAt?: number;
  organizationId?: string;
  audience?: string | string[];
  tokenSource?: string;
  deviceSessionId?: string;
  isModern: boolean;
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
  operation?: 'repository-access';
  headers?: Headers;
  organizationId?: string;
  tokenSource?: string;
  expiresIn?: number;
  legacyExpiresIn?: number;
  extra?: {
    botId?: string;
    createdOnPlatform?: string;
  };
};

export type CreateDelegatedResourceTokenOptions = {
  headers?: Headers;
  organizationId?: string;
  organizationRole?: 'owner' | 'admin' | 'member';
  tokenSource?: string;
  expiresIn?: number;
};

function resourceAudience(resource: Resource): string {
  return {
    api: KILO_API_AUDIENCE,
    gateway: KILO_GATEWAY_AUDIENCE,
    attribution: AI_ATTRIBUTION_AUDIENCE,
    pages: PAGES_AUDIENCE,
    'pages-dev': PAGES_DEV_AUDIENCE,
    'cloud-agent-next': CLOUD_AGENT_NEXT_AUDIENCE,
  }[resource];
}

export function isDelegableResource(value: unknown): value is DelegableResource {
  return (
    value === 'api' ||
    value === 'gateway' ||
    value === 'attribution' ||
    value === 'pages' ||
    value === 'pages-dev'
  );
}

export async function canIssueLegacyOrganizationToken(
  requestHeaders: Headers,
  user: Pick<User, 'id' | 'api_token_pepper'>
): Promise<boolean> {
  // Organization authorization has already authenticated the session or bearer.
  if (!requestHeaders.get('authorization')) return true;
  const bearer = tokenFromHeaders(requestHeaders);
  if (!bearer) return false;
  try {
    const verified = await verifyApiBearer(bearer);
    if (
      !bearerBoundToUser(verified, user.id, user.api_token_pepper) ||
      hasUnsafeLegacyClaims(verified.claimNames)
    ) {
      return false;
    }
    if (verified.claims.deviceSessionId !== undefined) {
      await assertActiveDeviceSession(verified.claims.deviceSessionId, user.id);
    }
    return true;
  } catch {
    return false;
  }
}

function tokenFromHeaders(requestHeaders: Headers): string | null {
  return extractBearerToken(requestHeaders.get('authorization'));
}

type VerifiedBearer = Extract<VerifiedKiloAuthContext, { type: 'bearer' }>;

/**
 * Verifies a bearer under the one claim policy the delegation entry points accept. Callers own the
 * failure policy: some return false, some throw unauthorized(), some rethrow.
 */
async function verifyApiBearer(bearer: string): Promise<VerifiedBearer> {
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
  verified: VerifiedBearer,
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

function hasUnsafeLegacyClaims(claimNames: readonly string[]): boolean {
  const allowed = new Set([
    'version',
    'kiloUserId',
    'apiTokenPepper',
    'env',
    'iat',
    'exp',
    'deviceAuthRequestCode',
    'deviceSessionId',
  ]);
  return claimNames.some(name => !allowed.has(name));
}

async function currentUser(expectedUser: User): Promise<User> {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, expectedUser.id),
  });
  if (!user || user.blocked_at || user.blocked_reason) unauthorized();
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
  const membership = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        eq(organization_memberships.organization_id, organizationId),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  if (!membership[0]) unauthorized();
}

function hasRestrictedPrincipalClaims(claimNames: readonly string[]): boolean {
  const allowed = new Set([
    'version',
    'kiloUserId',
    'apiTokenPepper',
    'env',
    'aud',
    'iat',
    'exp',
    'tokenPurpose',
    'credentialExchange',
    'deviceSessionId',
  ]);
  return claimNames.some(name => !allowed.has(name));
}

export async function getResourceDelegationAuthority(
  expectedUser: User,
  options?: { headers?: Headers; organizationId?: string }
): Promise<ResourceDelegationAuthority> {
  const requestHeaders = options?.headers ?? (await nextHeaders());
  const bearer = tokenFromHeaders(requestHeaders);
  const authorizationPresent = requestHeaders.has('authorization');
  const user = await currentUser(expectedUser);
  await assertCurrentOrganizationMembership(user.id, options?.organizationId);

  if (!bearer) {
    if (authorizationPresent) {
      unauthorized();
    }
    const session = await getUserFromSessionForCredentialIssuance({ requestHeaders });
    if (!session.user || session.user.id !== expectedUser.id) {
      unauthorized();
    }
    return {
      user,
      credentialKind: 'human-api',
      isModern: false,
      runtimeAdmission: userAdmission(user),
    };
  }

  let verified: VerifiedBearer;
  try {
    verified = await verifyApiBearer(bearer);
  } catch {
    unauthorized();
  }
  const claims = verified.claims;
  if (!bearerBoundToUser(verified, expectedUser.id, user.api_token_pepper)) {
    unauthorized();
  }

  if (claims.tokenPurpose !== undefined) {
    if (claims.tokenPurpose !== 'human-api' && claims.tokenPurpose !== 'device-access') {
      forbidden('Delegated credentials cannot mint resource control tokens');
    }
    if (claims.aud !== KILO_API_AUDIENCE || hasRestrictedPrincipalClaims(verified.claimNames)) {
      unauthorized();
    }
    if (claims.tokenPurpose === 'device-access') {
      if (!claims.deviceSessionId) unauthorized();
      await assertActiveDeviceSession(claims.deviceSessionId, user.id);
    }
    return {
      user,
      credentialKind: claims.tokenPurpose,
      expiresAt: claims.exp,
      organizationId: claims.organizationId,
      audience: claims.aud,
      tokenSource: claims.tokenSource,
      deviceSessionId: claims.deviceSessionId,
      isModern: true,
      runtimeAdmission: userAdmission(user),
    };
  }

  if (hasUnsafeLegacyClaims(verified.claimNames)) {
    forbidden('Unsupported legacy credential context');
  }
  const isLegacyDevice = claims.deviceSessionId !== undefined;
  if (isLegacyDevice) {
    if (!LEGACY_DEVICE_SESSION_LIFETIMES_SECONDS.includes(claims.exp - claims.iat)) {
      forbidden('Unsupported legacy credential context');
    }
    await assertActiveDeviceSession(claims.deviceSessionId, user.id);
  } else if (!isKiloCredentialExchangeEligible(verified, { legacy: 'five-year-api' })) {
    forbidden('Unsupported legacy credential context');
  }
  return {
    user,
    credentialKind: isLegacyDevice ? 'device-access' : 'human-api',
    expiresAt: claims.exp,
    isModern: false,
    deviceSessionId: claims.deviceSessionId,
    runtimeAdmission: userAdmission(user),
  };
}

export async function isModernResourceDelegationRequest(requestHeaders: Headers): Promise<boolean> {
  const bearer = tokenFromHeaders(requestHeaders);
  if (!bearer) return false;
  const verified = await verifyApiBearer(bearer);
  return verified.claims.tokenPurpose !== undefined;
}

async function createModernControlToken(
  authority: ResourceDelegationAuthority,
  resource: ControlResource,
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
    audience: resourceAudience(resource),
    issuedAt: now,
    expiresAt: now + expiresIn,
    tokenPurpose: authority.credentialKind,
    credentialExchange: false,
    extra: {
      organizationId: options?.organizationId ?? authority.organizationId,
      tokenSource: options?.tokenSource ?? authority.tokenSource,
      deviceSessionId: authority.deviceSessionId,
      botId: options?.extra?.botId,
      createdOnPlatform: options?.extra?.createdOnPlatform,
      runtimeAdmission: authority.runtimeAdmission,
      ...(options?.operation ? { cloudAgentControlScope: options.operation } : {}),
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

/** The claim this forwarding reads before it verifies: the one Cloud Agent scope it expects. It
 * selects the verification's expectation; a forged value fails that verification. */
const utsControlClaimsSchema = z.object({
  scope: z.enum([
    KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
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
    waitUntil
  );
  if (!verified.ok) {
    if (verified.status === 401) unauthorized();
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

  const tokenOrganizationId = verified.caller.org ?? undefined;
  if (tokenOrganizationId !== undefined && tokenOrganizationId !== options?.organizationId) {
    forbidden('Cloud Agent authority cannot broaden its resource or organization');
  }
  if (tokenOrganizationId === undefined && options?.organizationId !== undefined) {
    // The extension and mobile hold personal grants. A server-named organization (a session row)
    // is reachable only through a current membership, never a client header.
    await assertCurrentOrganizationMembership(user.id, options.organizationId);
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
  if (bearer) {
    // A UTS caller never reaches the legacy verifier and never mints a legacy API token.
    if (kiloApiBearerFamily(bearer) === 'uts') {
      return await forwardUtsControlToken(user, bearer, options);
    }
    let verified: VerifiedBearer;
    try {
      verified = await verifyApiBearer(bearer);
    } catch {
      unauthorized();
    }
    const scope = verified.claims.cloudAgentAuthority;
    if (scope !== undefined) {
      if (options?.operation) forbidden('Cloud Agent authority cannot change repository access');
      if (
        resource !== 'cloud-agent-next' ||
        (options?.organizationId ?? null) !== scope.organizationId
      ) {
        forbidden('Cloud Agent authority cannot broaden its resource or organization');
      }
      const current = await currentUser(user);
      if (!bearerBoundToUser(verified, current.id, current.api_token_pepper)) {
        unauthorized();
      }
      await assertCurrentOrganizationMembership(current.id, scope.organizationId ?? undefined);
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
  const authority = await getResourceDelegationAuthority(user, {
    headers: requestHeaders,
    organizationId: options?.organizationId,
  });
  if (authority.organizationId) {
    forbidden('Organization-scoped credentials cannot mint resource control tokens');
  }
  if (options?.operation) {
    if (authority.runtimeAdmission.source !== 'user') forbidden('User authorization required');
    return createModernControlToken(authority, resource, options);
  }
  if (!isResourceTokenIssuanceEnabled(resource)) {
    if (authority.isModern) {
      if (authority.credentialKind === 'device-access' && authority.deviceSessionId) {
        return await createModernControlToken(authority, resource, options);
      }
      throw new TypedResourceDelegationError(
        503,
        'MIGRATION_UNAVAILABLE',
        'Shared resource token migration is unavailable'
      );
    }
    const expiresIn = options?.legacyExpiresIn ?? TOKEN_EXPIRY.thirtyDays;
    const token = await generateApiToken(
      authority.user,
      {
        ...options?.extra,
        tokenSource: options?.tokenSource,
      },
      { expiresIn }
    );
    return {
      token,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
      user: authority.user,
      tokenSource: options?.tokenSource,
    };
  }
  return await createModernControlToken(authority, resource, options);
}

export async function createDelegatedResourceToken(
  user: User,
  resource: DelegableResource,
  options?: CreateDelegatedResourceTokenOptions
): Promise<{ token: string; expiresAt: string; user: User; tokenSource?: string }> {
  const forPages = isPagesResource(resource);
  if (forPages && options?.organizationId) {
    forbidden('Organization credentials cannot mint Pages tokens');
  }
  const authority = await getResourceDelegationAuthority(user, { headers: options?.headers });
  if (forPages && authority.organizationId) {
    forbidden('Organization credentials cannot mint Pages tokens');
  }
  let organizationRole = options?.organizationRole;
  if (options?.organizationId) {
    // Explicit delegation follows real organization membership, direct or inherited; a platform-admin
    // or support grant never stands in for the role a credential carries.
    // Control-token callers retain the direct-membership check in getResourceDelegationAuthority.
    const context = await getAuthorizedOrgContext(options.organizationId, undefined, {
      membershipOnly: true,
    });
    if (!context.success || context.data.user.id !== authority.user.id) {
      forbidden('Unauthorized organization resource delegation request');
    }
    const role = context.data.user.role;
    if (
      role === 'billing_manager' ||
      (resource === 'attribution' && role === 'admin') ||
      (organizationRole !== undefined && organizationRole !== role)
    ) {
      forbidden('Organization role cannot issue this resource token');
    }
    organizationRole = role;
  }
  if (authority.organizationId && authority.organizationId !== options?.organizationId) {
    forbidden('Scoped credentials cannot mint tokens for another organization');
  }
  if (authority.organizationId && authority.audience !== resourceAudience(resource)) {
    forbidden('Scoped credentials cannot broaden their resource audience');
  }
  if (!isResourceTokenIssuanceEnabled('delegated-resource')) {
    throw new TypedResourceDelegationError(
      503,
      'MIGRATION_UNAVAILABLE',
      'Shared resource token migration is unavailable'
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const maxLifetime = forPages ? PAGES_TOKEN_MAX_SECONDS : 15 * 60;
  const expiresIn = clampLifetimeSeconds({
    requested: options?.expiresIn,
    cap: maxLifetime,
    authorityExpiresAt: authority.expiresAt,
    now,
  });
  if (forPages) {
    // Pages holds the token only as an opaque bearer and trades it at the exchange for identity,
    // so it carries no pepper, organization context or token source.
    const payload = buildModernKiloTokenPayload({
      userId: authority.user.id,
      env: process.env.NODE_ENV,
      audience: resourceAudience(resource),
      issuedAt: now,
      expiresAt: now + expiresIn,
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
    });
    return {
      token: await signModernPayload(payload),
      expiresAt: new Date((now + expiresIn) * 1000).toISOString(),
      user: authority.user,
    };
  }
  const payload = buildModernKiloTokenPayload({
    userId: authority.user.id,
    pepper: authority.user.api_token_pepper,
    env: process.env.NODE_ENV,
    audience: resourceAudience(resource),
    issuedAt: now,
    expiresAt: now + expiresIn,
    tokenPurpose: 'delegated-workload',
    credentialExchange: false,
    extra: {
      organizationId: options?.organizationId ?? authority.organizationId,
      organizationRole,
      tokenSource: options?.tokenSource ?? authority.tokenSource,
    },
  });
  return {
    token: await signModernPayload(payload),
    expiresAt: new Date((now + expiresIn) * 1000).toISOString(),
    user: authority.user,
    tokenSource: options?.tokenSource ?? authority.tokenSource,
  };
}

import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { User } from '@kilocode/db/schema';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import type * as KiloTokenPolicy from '@kilocode/worker-utils/kilo-token-policy';
import { validateAuthorizationHeader } from '@kilocode/web-shared/lib/tokens';
import {
  getUserFromAuth,
  getUserFromBearerForCredentialExchange,
} from '@kilocode/web-shared/lib/user/server';
import {
  baseProcedure,
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { workspaceFoldersRouter } from '@/routers/workspace-folders-router';
import {
  createControlTokenForRequest,
  getResourceDelegationAuthority,
} from './resource-delegation';
import { GET as getIdentity } from '@/app/api/user/route';
import { toClientUser } from '@/lib/user/client-user';
import {
  personalPrepareSessionNextSchema,
  organizationPrepareSessionNextSchema,
} from '@/routers/cloud-agent-next-schemas';

const secret = 'fixture-only-web-cloud-agent-secret';
const mockHeaders = jest.fn();
const mockFindUser = jest.fn();
const mockMembership = jest.fn();
const mockDirectMembership = jest.fn();
const mockGetServerSession = jest.fn();
const mockResolver = jest.fn();
const mockSsoPolicy = jest.fn();
const mockWorkspaceSidebarStatus = jest.fn<Promise<{ allowed: boolean }>, []>();

jest.mock('@kilocode/worker-utils/kilo-token-policy', () => {
  const actual = jest.requireActual<typeof KiloTokenPolicy>(
    '@kilocode/worker-utils/kilo-token-policy'
  );
  return {
    ...actual,
    verifyKiloTokenForPolicy: jest.fn(actual.verifyKiloTokenForPolicy),
  };
});
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: () => ({ workspaceSidebarStatus: mockWorkspaceSidebarStatus }),
  rethrowCloudAgentError: (error: unknown) => {
    throw error;
  },
}));
jest.mock('@/lib/cloud-agent/session-events', () => ({ queueWorkspaceUpdates: jest.fn() }));
jest.mock('next/headers', () => ({ headers: () => mockHeaders(), cookies: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUser(...args),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: { kilocode_users: { findFirst: (...args: unknown[]) => mockFindUser(...args) } },
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: () => mockDirectMembership() }) }),
      }),
    }),
  },
  readDb: {},
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-sso-policy'),
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockSsoPolicy(...args),
}));
jest.mock('@kilocode/worker-utils/organization-membership', () => ({
  ...jest.requireActual<object>('@kilocode/worker-utils/organization-membership'),
  hasEffectiveOrganizationAccess: (...args: unknown[]) => mockMembership(...args),
}));
jest.mock('@/lib/organizations/organization-auth', () => ({ getAuthorizedOrgContext: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ORGANIZATION_ID_HEADER: 'X-KiloCode-OrganizationId',
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
  sentryLogger: () => jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/admin-access-log', () => ({
  authViaTokenFromHeaders: (headers: Headers) => headers.has('authorization'),
  clientIpFromHeaders: () => null,
  routeFromHeaders: () => null,
  methodFromHeaders: (_headers: Headers, requestMethod?: string | null) => requestMethod ?? null,
  userAgentProductFromHeaders: () => null,
  emitAdminAccessEvent: jest.fn(),
  emitPrivilegedAccessEvent: jest.fn(),
  recordKiloAdminElevation: jest.fn(),
  recordKiloAdminElevationForRequest: jest.fn(),
  elevateViaKiloAdmin: async (_ctx: unknown, params: { grant: unknown }) => params.grant,
  serviceTarget: (service: string) => `service:${service}`,
  organizationTarget: (id: string) => `organization:${id}`,
}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  isWebSessionCurrent: () => true,
  readWebSessionPepper: async () => null,
}));
jest.mock('@sentry/nextjs', () => ({
  setTag: jest.fn(),
  trpcMiddleware:
    () =>
    ({ next }: { next: () => unknown }) =>
      next(),
}));
jest.mock('@kilocode/web-shared/lib/app-headers', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/app-headers'),
  isMobileClient: () => false,
}));
jest.mock('@kilocode/web-shared/lib/trpc/control-plane-budget', () => ({
  withControlPlaneBudget: ({ next }: { next: () => unknown }) => next(),
  controlPlanePathFromInfo: () => 'fixture',
  controlPlaneTypeFromInfo: () => 'mutation',
}));

const now = Math.floor(Date.now() / 1000);
const organizationId = '11111111-1111-4111-8111-111111111111';
const user = {
  id: 'oauth/fixture-user',
  api_token_pepper: null,
  google_user_email: 'fixture@example.com',
  blocked_at: null,
  blocked_reason: null,
  is_admin: false,
} as User;
const scope: CloudAgentAuthority = {
  version: 1,
  ownerId: user.id,
  parentSessionId: 'workspace_fixture-parent',
  organizationId: null,
  authorizationId: '22222222-2222-4222-8222-222222222222',
  expiresAt: now + 24 * 60 * 60,
};
const launch = {
  githubRepo: 'acme/repo',
  model: 'provider/model',
  mode: 'code',
  prompt: 'Launch the child',
  autoInitiate: true,
  operationKey: '33333333-3333-4333-8333-333333333333',
};
function scopedClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 3,
    kiloUserId: user.id,
    apiTokenPepper: user.api_token_pepper,
    env: process.env.NODE_ENV,
    aud: 'kilo-api',
    iat: now,
    exp: scope.expiresAt,
    tokenPurpose: 'delegated-workload',
    credentialExchange: false,
    cloudAgentAuthority: scope,
    ...overrides,
  };
}
function bearer(claims: Record<string, unknown> = scopedClaims(), signingSecret = secret) {
  return new Headers({
    authorization: `Bearer ${jwt.sign(claims, signingSecret, { algorithm: 'HS256' })}`,
  });
}
const router = createTRPCRouter({
  cloudAgentNext: createTRPCRouter({
    prepareSession: baseProcedure
      .input(personalPrepareSessionNextSchema)
      .mutation(({ input }) => mockResolver(input)),
    sendMessage: baseProcedure
      .input(z.object({ prompt: z.string() }))
      .mutation(() => mockResolver()),
  }),
  organizations: createTRPCRouter({
    cloudAgentNext: createTRPCRouter({
      prepareSession: baseProcedure
        .input(organizationPrepareSessionNextSchema)
        .mutation(({ input }) => mockResolver(input)),
    }),
  }),
  user: createTRPCRouter({ getMe: baseProcedure.query(() => mockResolver()) }),
});
function context(authority: CloudAgentAuthority | undefined = scope): TRPCContext {
  return { user, cloudAgentAuthority: authority };
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, NEXTAUTH_SECRET: secret });
  jest.clearAllMocks();
  mockHeaders.mockResolvedValue(bearer());
  mockFindUser.mockResolvedValue(user);
  mockMembership.mockResolvedValue(true);
  mockDirectMembership.mockResolvedValue([{ id: 'fixture-membership' }]);
  mockWorkspaceSidebarStatus.mockResolvedValue({ allowed: true });
  mockSsoPolicy.mockResolvedValue({ status: 'not_required', organizationId });
  mockGetServerSession.mockResolvedValue({ kiloUserId: user.id });
  mockResolver.mockResolvedValue('launched');
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('verified scoped web authentication', () => {
  it('projects only identity and verified scope through /api/user', async () => {
    const response = await getIdentity();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: user.id, cloudAgentAuthority: scope });
    const auth = await getUserFromAuth({ adminOnly: false, requestPathname: '/api/user' });
    expect(auth.cloudAgentAuthority).toEqual(scope);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
  it('allows models.list discovery on scoped HTTP paths for personal and signed-org authority', async () => {
    expect(
      (await getUserFromAuth({ adminOnly: false, requestPathname: '/api/trpc/models.list' })).user
        ?.id
    ).toBe(user.id);
    const orgScope = { ...scope, organizationId };
    mockHeaders.mockResolvedValue(
      bearer(scopedClaims({ organizationId, cloudAgentAuthority: orgScope }))
    );
    expect(
      (await getUserFromAuth({ adminOnly: false, requestPathname: '/api/trpc/models.list' })).user
        ?.id
    ).toBe(user.id);
  });
  it.each([
    undefined,
    '/api/profile',
    '/api/trpc/user.getMe',
    '/api/trpc/cloudAgentNext.prepareSession,user.getMe',
    '/api/trpc/models.preferred',
    '/api/trpc/models.list,user.getMe',
  ])('denies direct REST and unrelated procedure paths %s', async requestPathname => {
    const headers = bearer();
    headers.set('x-pathname', '/api/user');
    mockHeaders.mockResolvedValue(headers);
    const auth = await getUserFromAuth({ adminOnly: false, requestPathname });
    expect(auth.user).toBeNull();
    expect(auth.credentialsRejected).toBe(true);
    expect(mockFindUser).not.toHaveBeenCalled();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
  it.each([
    { aud: 'cloud-agent-next' },
    { exp: 1 },
    { kiloUserId: 'forged-owner' },
    { iat: now + 10 },
    { apiTokenPepper: 'stale' },
    { runtimeAdmission: {} },
    { futureRestriction: false },
    { tokenPurpose: 'human-api' },
    { organizationId },
  ])('denies malformed/widened scope without session downgrade %j', async overrides => {
    mockHeaders.mockResolvedValue(bearer(scopedClaims(overrides)));
    const auth = await getUserFromAuth({ adminOnly: false, requestPathname: '/api/user' });
    expect(auth.user).toBeNull();
    expect(auth.credentialsRejected).toBe(true);
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
  it('denies forged signature, admin access and conflicting personal org headers', async () => {
    mockHeaders.mockResolvedValue(bearer(scopedClaims(), 'forged-secret'));
    expect((await getIdentity()).status).toBe(401);
    mockHeaders.mockResolvedValue(bearer());
    expect(
      (await getUserFromAuth({ adminOnly: true, requestPathname: '/api/user' })).user
    ).toBeNull();
    const headers = bearer();
    headers.set('X-KiloCode-OrganizationId', organizationId);
    mockHeaders.mockResolvedValue(headers);
    expect((await getIdentity()).status).toBe(403);
  });
  it('rechecks scope expiry after awaiting current-user authorization', async () => {
    mockFindUser.mockImplementation(async () => {
      jest.spyOn(Date, 'now').mockReturnValue(scope.expiresAt * 1000);
      return user;
    });
    expect((await getIdentity()).status).toBe(401);
  });
  it('rechecks scope expiry after awaiting authorization in the verified-bearer-policy path', async () => {
    mockFindUser.mockImplementation(async () => {
      jest.spyOn(Date, 'now').mockReturnValue(scope.expiresAt * 1000);
      return user;
    });
    const auth = await getUserFromAuth({
      adminOnly: false,
      requestPathname: '/api/user',
      verifyBearerForPolicy: true,
    });
    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(401);
  });
  it('checks current scoped org membership and preserves signed org metadata', async () => {
    const orgScope = {
      ...scope,
      organizationId,
    };
    mockHeaders.mockResolvedValue(
      bearer(scopedClaims({ organizationId, cloudAgentAuthority: orgScope }))
    );
    expect(
      (await getUserFromAuth({ adminOnly: false, requestPathname: '/api/user' })).organizationId
    ).toBe(organizationId);
    mockMembership.mockResolvedValue(false);
    expect((await getIdentity()).status).toBe(403);
  });
  it('retains ordinary bearer and browser-session behavior without trusted pathname', async () => {
    const claims = scopedClaims();
    delete claims.cloudAgentAuthority;
    mockHeaders.mockResolvedValue(
      bearer({ ...claims, tokenPurpose: 'human-api', credentialExchange: true })
    );
    expect((await getUserFromAuth({ adminOnly: false })).user?.id).toBe(user.id);
    expect(await (await getIdentity()).json()).toEqual(toClientUser(user));
    // A browser that holds only the retired NextAuth credential is not signed in here.
    mockHeaders.mockResolvedValue(new Headers({ cookie: 'next-auth.session-token=test-session' }));
    expect((await getUserFromAuth({ adminOnly: false })).user).toBeNull();
    expect(mockGetServerSession).not.toHaveBeenCalled();
  });
  it('rejects scoped general credential exchange and missing trusted path in lower-level validation', async () => {
    expect(
      (await getUserFromBearerForCredentialExchange(bearer(), { legacy: 'five-year-api' })).user
    ).toBeNull();
    const headers = bearer();
    headers.set('x-pathname', '/api/user');
    await expect(validateAuthorizationHeader(headers)).resolves.toHaveProperty(
      'reason',
      'cloud_agent_authority_denied'
    );
  });
});

describe('raw tRPC scope enforcement', () => {
  it('uses actual request URL/headers and preserves authority in context', async () => {
    const req = new Request('https://fixture.invalid/api/trpc/cloudAgentNext.prepareSession', {
      headers: bearer(),
    });
    const ctx = await createTRPCContext({ req });
    expect(ctx.cloudAgentAuthority).toEqual(scope);
    expect(await router.createCaller(ctx).cloudAgentNext.prepareSession(launch)).toBe('launched');
    const forbidden = new Request('https://fixture.invalid/api/trpc/user.getMe', {
      headers: bearer(),
    });
    await expect(createTRPCContext({ req: forbidden })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });
  it('does not use spoofed x-pathname when no actual request URL exists', async () => {
    const headers = bearer();
    headers.set('x-pathname', '/api/trpc/cloudAgentNext.prepareSession');
    mockHeaders.mockResolvedValue(headers);
    await expect(createTRPCContext()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
  it.each([
    { profileId: organizationId },
    { envVars: {} },
    { mcpServers: {} },
    { setupCommands: [] },
    { cloudAgentSpawn: {} },
    { attachments: {} },
    { gitUrl: 'https://fixture.invalid' },
    { initialPayload: {} },
    { futureEscapeField: true },
    { parentCloudAgentSessionId: 'workspace_sibling' },
    { parentCloudAgentSessionId: scope.parentSessionId },
    { allowSubagentSessions: 'true' },
    { organizationId },
    { autoInitiate: false },
  ])('rejects raw widening before schema strips unknown fields %j', async overrides => {
    const input = { ...launch, ...overrides } as z.input<typeof personalPrepareSessionNextSchema>;
    await expect(
      router.createCaller(context()).cloudAgentNext.prepareSession(input)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockResolver).not.toHaveBeenCalled();
  });
  it('allows normally valid repository and model choices', async () => {
    const request = {
      ...launch,
      githubRepo: 'Other-Org/AnotherRepo',
      model: 'another-provider/another-model',
    };
    expect(await router.createCaller(context()).cloudAgentNext.prepareSession(request)).toBe(
      'launched'
    );
    expect(mockResolver).toHaveBeenCalledWith(request);
  });
  it('denies unrelated procedures, expired scope and user mismatch', async () => {
    const caller = router.createCaller(context());
    await expect(caller.user.getMe()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.cloudAgentNext.sendMessage({ prompt: 'escape' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      router.createCaller(context({ ...scope, expiresAt: 1 })).cloudAgentNext.prepareSession(launch)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      router
        .createCaller({ ...context(), user: { ...user, id: 'other-user' } })
        .cloudAgentNext.prepareSession(launch)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('allows only the matching org procedure/input and does not change ordinary callers', async () => {
    const orgScope: CloudAgentAuthority = {
      ...scope,
      organizationId,
    };
    const caller = router.createCaller(context(orgScope));
    expect(
      await caller.organizations.cloudAgentNext.prepareSession({ ...launch, organizationId })
    ).toBe('launched');
    await expect(
      caller.organizations.cloudAgentNext.prepareSession({
        ...launch,
        organizationId: '22222222-2222-4222-8222-222222222222',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      await router
        .createCaller({ user })
        .cloudAgentNext.prepareSession({ ...launch, autoInitiate: false })
    ).toBe('launched');
  });
});

describe('scope-preserving control token exchange', () => {
  it('mints only cloud-agent control with identical scope and parent expiration', async () => {
    const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: bearer(),
      expiresIn: 100_000,
    });
    const claims = jwt.verify(result.token, secret) as jwt.JwtPayload;
    expect(claims).toMatchObject({
      aud: 'cloud-agent-next',
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      exp: scope.expiresAt,
      cloudAgentAuthority: scope,
    });
    expect(claims.runtimeAdmission).toBeUndefined();
    expect(claims.runtimeAuthorization).toBeUndefined();
    expect(claims.isAdmin).toBeUndefined();
    expect(result.expiresAt).toBe(new Date(scope.expiresAt * 1000).toISOString());
  });
  it('cannot mint other delegations, change org, re-exchange control, or use stale principal', async () => {
    await expect(getResourceDelegationAuthority(user, { headers: bearer() })).rejects.toMatchObject(
      { status: 403 }
    );
    await expect(
      createControlTokenForRequest(user, 'cloud-agent-next', { headers: bearer(), organizationId })
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      createControlTokenForRequest(user, 'cloud-agent-next', {
        headers: bearer(scopedClaims({ aud: 'cloud-agent-next' })),
      })
    ).rejects.toMatchObject({ status: 401 });
    mockFindUser.mockResolvedValue({ ...user, api_token_pepper: 'rotated' });
    await expect(
      createControlTokenForRequest(user, 'cloud-agent-next', { headers: bearer() })
    ).rejects.toMatchObject({ status: 401 });
  });
  it('requires current direct org membership and preserves signed org exactly', async () => {
    const orgScope = {
      ...scope,
      organizationId,
    };
    const headers = bearer(scopedClaims({ organizationId, cloudAgentAuthority: orgScope }));
    const issued = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers,
      organizationId,
    });
    expect(jwt.verify(issued.token, secret)).toMatchObject({
      organizationId,
      cloudAgentAuthority: orgScope,
    });
    mockDirectMembership.mockResolvedValue([]);
    await expect(
      createControlTokenForRequest(user, 'cloud-agent-next', { headers, organizationId })
    ).rejects.toMatchObject({ status: 401 });
  });
  it('admits a delegated cloudAgentAuthority control token for an SSO-required organization based on live membership', async () => {
    const orgScope = { ...scope, organizationId };
    const headers = bearer(scopedClaims({ organizationId, cloudAgentAuthority: orgScope }));
    mockSsoPolicy.mockResolvedValue({ status: 'required', organizationId });
    const issued = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers,
      organizationId,
    });
    expect(jwt.verify(issued.token, secret)).toMatchObject({
      organizationId,
      cloudAgentAuthority: orgScope,
    });
    expect(mockSsoPolicy).not.toHaveBeenCalled();
  });

  it('keeps ordinary human control exchange and rejects non-spawn delegated credentials', async () => {
    const claims = scopedClaims();
    delete claims.cloudAgentAuthority;
    const human = bearer({ ...claims, tokenPurpose: 'human-api', credentialExchange: true });
    const issued = await createControlTokenForRequest(user, 'cloud-agent-next', { headers: human });
    expect(jwt.verify(issued.token, secret)).toMatchObject({
      tokenPurpose: 'human-api',
      runtimeAdmission: { source: 'user' },
    });
    await expect(
      createControlTokenForRequest(user, 'cloud-agent-next', { headers: bearer(claims) })
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('verified Cloud Agent bearer proof reuse', () => {
  const orgScope: CloudAgentAuthority = { ...scope, organizationId };
  const orgHeaders = () => bearer(scopedClaims({ organizationId, cloudAgentAuthority: orgScope }));

  async function verifiedCloudAgentAuthFor(headers: Headers) {
    const auth = await getUserFromAuth({
      adminOnly: false,
      requestHeaders: headers,
      requestPathname: '/api/trpc/workspaceFolders.grantStatus',
      verifyBearerForPolicy: true,
    });
    return auth.user ? auth.verifiedCloudAgentAuth : undefined;
  }

  it('runs JWT verification, primary user and direct membership reads once for an org-scoped grantStatus poll', async () => {
    const headers = orgHeaders();
    const req = new Request('https://fixture.invalid/api/trpc/workspaceFolders.grantStatus', {
      headers,
    });
    const ctx = await createTRPCContext({
      req,
      info: { type: 'query', calls: [{ path: 'workspaceFolders.grantStatus' }] },
    });
    expect(ctx.cloudAgentAuthority).toEqual(orgScope);
    expect(ctx.verifiedCloudAgentAuth).toBeDefined();

    const caller = createCallerFactory(
      createTRPCRouter({ workspaceFolders: workspaceFoldersRouter })
    )(ctx);
    await expect(caller.workspaceFolders.grantStatus({ organizationId })).resolves.toEqual({
      allowed: true,
    });

    expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
    expect(mockDirectMembership).toHaveBeenCalledTimes(1);
    expect(mockMembership).not.toHaveBeenCalled();
  });

  it('reuses the verified bearer, primary user and direct membership proof when minting control tokens', async () => {
    const headers = orgHeaders();
    const proof = await verifiedCloudAgentAuthFor(headers);
    expect(proof).toBeDefined();
    jest.mocked(verifyKiloTokenForPolicy).mockClear();
    mockFindUser.mockClear();
    mockDirectMembership.mockClear();

    const issued = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers,
      organizationId,
      verifiedCloudAgentAuth: proof,
    });

    expect(jwt.verify(issued.token, secret)).toMatchObject({
      organizationId,
      cloudAgentAuthority: orgScope,
    });
    expect(jest.mocked(verifyKiloTokenForPolicy)).not.toHaveBeenCalled();
    expect(mockFindUser).not.toHaveBeenCalled();
    expect(mockDirectMembership).not.toHaveBeenCalled();
  });

  it('falls back to full verification and primary reads for an unbranded proof', async () => {
    const headers = bearer();
    const issued = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers,
      verifiedCloudAgentAuth: {
        verifiedBearer: {},
        user,
        directOrganizationId: null,
        bearerDigest: '00',
      } as never,
    });

    expect(issued.token).toEqual(expect.any(String));
    expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
  });

  it('falls back to full verification and primary reads when the proof was minted for another bearer', async () => {
    const proof = await verifiedCloudAgentAuthFor(bearer());
    expect(proof).toBeDefined();
    const differentBearer = bearer(scopedClaims({ iat: now - 1 }));
    jest.mocked(verifyKiloTokenForPolicy).mockClear();
    mockFindUser.mockClear();

    const issued = await createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: differentBearer,
      verifiedCloudAgentAuth: proof,
    });

    expect(issued.token).toEqual(expect.any(String));
    expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
  });

  it('falls back to full verification and primary reads when the proof belongs to another user', async () => {
    const headers = bearer();
    const proof = await verifiedCloudAgentAuthFor(headers);
    expect(proof).toBeDefined();
    jest.mocked(verifyKiloTokenForPolicy).mockClear();
    mockFindUser.mockClear();

    const issued = await createControlTokenForRequest(
      { ...user, id: 'oauth/other-fixture-user' },
      'cloud-agent-next',
      { headers, verifiedCloudAgentAuth: proof }
    );

    expect(issued.token).toEqual(expect.any(String));
    expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
  });

  it('refuses inherited parent-org membership without direct membership under verifyBearerForPolicy', async () => {
    const headers = orgHeaders();
    mockDirectMembership.mockResolvedValue([]);
    mockMembership.mockResolvedValue(true);

    const auth = await getUserFromAuth({
      adminOnly: false,
      requestHeaders: headers,
      requestPathname: '/api/user',
      verifyBearerForPolicy: true,
    });

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    expect(mockDirectMembership).toHaveBeenCalledTimes(1);
  });

  it('rejects an expired scoped token for grantStatus with 401', async () => {
    const headers = orgHeaders();
    mockFindUser.mockImplementation(async () => {
      jest.spyOn(Date, 'now').mockReturnValue(scope.expiresAt * 1000);
      return user;
    });

    await expect(
      createTRPCContext({
        req: new Request('https://fixture.invalid/api/trpc/workspaceFolders.grantStatus', {
          headers,
        }),
        info: { type: 'query', calls: [{ path: 'workspaceFolders.grantStatus' }] },
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('ordinary prepare schema', () => {
  it.each(['workspace:new-chat', 'workspace:workspace_22345678-1234-4234-8234-123456789abc'])(
    'preserves the %s callback through personal and organization web prepare schemas',
    url => {
      const input = { ...launch, callbackTarget: { url } };
      expect(personalPrepareSessionNextSchema.parse(input).callbackTarget).toEqual(
        input.callbackTarget
      );
      expect(
        organizationPrepareSessionNextSchema.parse({ ...input, organizationId }).callbackTarget
      ).toEqual(input.callbackTarget);
    }
  );
  it('strips the retired spawn opt-in through prepare parsing', () => {
    expect(
      personalPrepareSessionNextSchema.parse({ ...launch, allowSubagentSessions: true })
    ).not.toHaveProperty('allowSubagentSessions');
    expect(
      organizationPrepareSessionNextSchema.parse({
        ...launch,
        organizationId,
        allowSubagentSessions: true,
      })
    ).not.toHaveProperty('allowSubagentSessions');
  });
});

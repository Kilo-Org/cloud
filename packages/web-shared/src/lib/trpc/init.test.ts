jest.mock('@kilocode/web-shared/lib/user/server', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/server'
  );
  return {
    ...actual,
    getUserFromAuth: jest.fn(),
  };
});

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import {
  getUserFromAuth,
  type VerifiedCloudAgentBearerAuth,
} from '@kilocode/web-shared/lib/user/server';
import {
  adminProcedure,
  baseProcedure,
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
  requireStaffAuthority,
  type TRPCContext,
} from './init';
import {
  recordKiloAdminElevation,
  setAdminAccessSinkForTest,
  UNSCOPED_TARGET,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  staffRefusalKind,
  staffRefusalTrpcError,
} from '@kilocode/web-shared/lib/admin/admin-guard';
import { resetAdminNetworkConfigForTest } from '@kilocode/web-shared/lib/admin/admin-network';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

describe('createTRPCContext resolvedAuth', () => {
  afterEach(() => {
    mockedGetUserFromAuth.mockReset();
  });

  test('reuses request-resolved auth without reading it again', async () => {
    const user = defineTestUser({ id: 'user-resolved' });
    const context = await createTRPCContext({
      req: new Request('https://example.test/api/trpc/user.getMe'),
      resolvedAuth: { user, authFailedResponse: null },
    });

    expect(context.user).toBe(user);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  test('ignores resolved auth when a UTS scope is set', async () => {
    const resolvedUser = defineTestUser({ id: 'user-resolved' });
    const verifiedUser = defineTestUser({ id: 'user-verified' });
    mockedGetUserFromAuth.mockResolvedValue({
      user: verifiedUser,
      authFailedResponse: null,
    });

    const context = await createTRPCContext({
      req: new Request('https://example.test/api/trpc/user.getMe'),
      uts: { scope: 'kilo-api:profile.read' },
      resolvedAuth: { user: resolvedUser, authFailedResponse: null },
    });

    expect(context.user).toBe(verifiedUser);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({ uts: { scope: 'kilo-api:profile.read' } })
    );
  });

  test('omits browserSso for legacy API bearer tokens while legacy SSO rollout is deferred', async () => {
    const user = defineTestUser({ id: 'user-legacy-bearer' });
    const context = await createTRPCContext({
      req: new Request('https://example.test/api/trpc/usageAnalytics.getTable', {
        headers: { authorization: 'Bearer legacy-token' },
      }),
      resolvedAuth: {
        user,
        authFailedResponse: null,
        credential: 'human_bearer',
      },
    });

    expect(context.authViaToken).toBe(true);
    expect(context.userBearerFamily).toBeUndefined();
    expect(context.browserSso).toBeUndefined();
  });

  test('propagates verified runtime-proxied credential provenance to the context', async () => {
    const user = defineTestUser({ id: 'user-runtime-proxied' });

    const proxied = await createTRPCContext({
      req: new Request('https://example.test/api/trpc/user.getMe'),
      resolvedAuth: { user, authFailedResponse: null, cloudAgentRuntimeProxied: true },
    });
    const unproxied = await createTRPCContext({
      req: new Request('https://example.test/api/trpc/user.getMe'),
      resolvedAuth: { user, authFailedResponse: null, cloudAgentRuntimeProxied: false },
    });

    expect(proxied.cloudAgentRuntimeProxied).toBe(true);
    expect(unproxied.cloudAgentRuntimeProxied).toBeUndefined();
  });
});

describe('createTRPCContext workspaceFolders.grantStatus bearer policy', () => {
  afterEach(() => {
    mockedGetUserFromAuth.mockReset();
  });

  const grantStatusUrl = 'https://example.test/api/trpc/workspaceFolders.grantStatus';
  const grantStatusInfo = {
    type: 'query' as const,
    calls: [{ path: 'workspaceFolders.grantStatus' }],
  };

  test('requests policy verification and forwards the proof for a single grantStatus call', async () => {
    const user = defineTestUser({ id: 'user-grant-status' });
    const verifiedCloudAgentAuth = {
      fixture: 'verified-cloud-agent-auth',
    } as unknown as VerifiedCloudAgentBearerAuth;
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      verifiedCloudAgentAuth,
    });

    const context = await createTRPCContext({
      req: new Request(grantStatusUrl),
      info: grantStatusInfo,
    });

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({ verifyBearerForPolicy: true })
    );
    expect(context.verifiedCloudAgentAuth).toBe(verifiedCloudAgentAuth);
  });

  test('requests policy verification from the exact pathname when call info is absent', async () => {
    const user = defineTestUser({ id: 'user-grant-status-pathname' });
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

    await createTRPCContext({ req: new Request(grantStatusUrl) });

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({ verifyBearerForPolicy: true })
    );
  });

  const ordinaryCases: Array<{
    label: string;
    info: { type?: 'query' | 'mutation'; calls?: ReadonlyArray<{ path: string }> };
    url: string;
    uts?: { scope: 'kilo-api:profile.read' };
  }> = [
    {
      label: 'another procedure',
      info: { type: 'query', calls: [{ path: 'user.getMe' }] },
      url: 'https://example.test/api/trpc/user.getMe',
    },
    {
      label: 'a mixed batch',
      info: {
        type: 'query',
        calls: [{ path: 'workspaceFolders.grantStatus' }, { path: 'user.getMe' }],
      },
      url: 'https://example.test/api/trpc/workspaceFolders.grantStatus,user.getMe',
    },
    {
      label: 'a mutation',
      info: { type: 'mutation', calls: [{ path: 'workspaceFolders.grantStatus' }] },
      url: grantStatusUrl,
    },
    {
      label: 'a UTS-scoped request',
      info: grantStatusInfo,
      url: grantStatusUrl,
      uts: { scope: 'kilo-api:profile.read' },
    },
  ];

  test.each(ordinaryCases)(
    'does not request policy verification for $label',
    async ({ info, url, uts }) => {
      const user = defineTestUser({ id: 'user-ordinary-auth' });
      mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

      await createTRPCContext({
        req: new Request(url),
        info,
        ...(uts === undefined ? {} : { uts }),
      });

      expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
        expect.not.objectContaining({ verifyBearerForPolicy: true })
      );
    }
  );
});

const testRouter = createTRPCRouter({
  ping: adminProcedure.query(() => 'ok'),
  chainedDenial: adminProcedure
    .use(async () => {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Specialized guard denied' });
    })
    .query(() => 'unreachable'),
  // Stands in for the `is_admin` bypasses on regular procedures, which can only
  // name their procedure if `baseProcedure` publishes it onto the context.
  bypass: baseProcedure.mutation(async ({ ctx }) => {
    await recordKiloAdminElevation(ctx, {
      reason: 'cli_session_cross_org_query',
      target: UNSCOPED_TARGET,
    });
    return 'ok';
  }),
});
const createCaller = createCallerFactory(testRouter);

function ctxFor(overrides: Partial<TRPCContext> & Pick<TRPCContext, 'user'>): TRPCContext {
  // A browser session with a bound web session id, as every staff request has; a test that wants
  // a legacy unbound session overrides `webSessionId`.
  return {
    authViaToken: false,
    tokenSource: null,
    ip: null,
    webSessionId: 'test-web-session',
    ...overrides,
  };
}

let events: AdminAccessEvent[];

beforeEach(() => {
  events = [];
  setAdminAccessSinkForTest(event => events.push(event));
});

afterEach(() => {
  setAdminAccessSinkForTest(null);
});

describe('adminProcedure admin_access telemetry', () => {
  test('emits a trpc session event for a web-console admin', async () => {
    const caller = createCaller(
      ctxFor({
        user: await insertTestUser({ is_admin: true, is_super_admin: true }),
        credential: 'session',
        ip: '9.9.9.9',
      })
    );

    await expect(caller.ping()).resolves.toBe('ok');

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: 'admin_access',
      surface: 'trpc',
      kind: 'admin_guard',
      authVia: 'session',
      adminTier: 'super_admin',
      route: 'ping',
      method: 'query',
      ip: '9.9.9.9',
      tokenSource: null,
    });
  });

  test('refuses a bearer admin and reports the token and its denial', async () => {
    const caller = createCaller(
      ctxFor({
        user: defineTestUser({ is_admin: true, is_super_admin: false }),
        authViaToken: true,
        tokenSource: 'cloud-agent',
      })
    );

    await expect(caller.ping()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    });

    expect(events.map(event => event.kind)).toEqual(['admin_guard', 'privileged_access']);
    expect(events[0]).toMatchObject({
      surface: 'trpc',
      kind: 'admin_guard',
      authVia: 'token',
      adminTier: 'platform_admin',
      credential: 'delegated_workload',
      wouldBlock: true,
      tokenSource: 'cloud-agent',
    });
    expect(events[1]).toMatchObject({
      kind: 'privileged_access',
      credential: 'delegated_workload',
      outcome: 'denied',
      actionClass: 'platform_read',
    });
  });

  test('refuses a context that never established a browser session', async () => {
    // The app-shell context and other hand-built contexts carry no credential.
    const caller = createCaller(ctxFor({ user: await insertTestUser({ is_admin: true }) }));

    await expect(caller.ping()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    });
  });

  test('uses the primary row: a revoked admin is refused although the context says admin', async () => {
    const revoked = await insertTestUser({ is_admin: false });
    const caller = createCaller(
      ctxFor({ user: { ...revoked, is_admin: true }, credential: 'session' })
    );

    const error = await caller.ping().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: 'Admin access required' });
    expect(staffRefusalKind(error)).toBe('not_staff');
  });

  test('refuses a browser session whose pepper the primary row no longer holds', async () => {
    const admin = await insertTestUser({ is_admin: true, web_session_pepper: 'current-pepper' });
    const caller = createCaller(
      ctxFor({ user: admin, credential: 'session', webSessionPepper: 'revoked-pepper' })
    );

    const error = await caller.ping().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: 'Reauthentication required' });
    expect(staffRefusalKind(error)).toBe('reauth');
  });

  // Regression: a `{ user }`-shaped context that omits the derived `credential`
  // falls back to the same four-input derivation as the request boundary. A
  // delegated Cloud Agent authority must not be mislabeled as a human bearer.
  test('classifies a delegated authority in the credential fallback like the boundary does', async () => {
    const delegatedUser = defineTestUser({ is_admin: true, is_super_admin: false });
    const delegatedRouter = createTRPCRouter({
      models: createTRPCRouter({
        list: adminProcedure.query(() => 'ok'),
      }),
    });
    const caller = createCallerFactory(delegatedRouter)(
      ctxFor({
        user: delegatedUser,
        authViaToken: true,
        tokenSource: null,
        cloudAgentAuthority: {
          version: 1,
          ownerId: delegatedUser.id,
          parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          organizationId: null,
          authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        } as unknown as CloudAgentAuthority,
      })
    );

    await expect(caller.models.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(events[0]).toMatchObject({
      kind: 'admin_guard',
      credential: 'delegated_workload',
      wouldBlock: true,
    });
  });

  test('emits only the guard event when a chained guard refuses a session request', async () => {
    const caller = createCaller(
      ctxFor({
        user: await insertTestUser({ is_admin: true, is_super_admin: false }),
        credential: 'session',
      })
    );

    await expect(caller.chainedDenial()).rejects.toThrow('Specialized guard denied');

    expect(events.map(event => event.kind)).toEqual(['admin_guard']);
    expect(events[0]).toMatchObject({ kind: 'admin_guard', credential: 'session' });
  });

  test('emits a denied privileged_access event for a non-admin bearer caller', async () => {
    const user = defineTestUser({ is_admin: false });
    const caller = createCaller(ctxFor({ user, authViaToken: true }));

    await expect(caller.ping()).rejects.toThrow();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'privileged_access',
      credential: 'human_bearer',
      outcome: 'denied',
      actionClass: 'platform_read',
      // A resolved non-admin is attributable to its account, but carries no
      // tier: the denial itself is the finding.
      kiloUserId: user.id,
      email: user.google_user_email,
      adminTier: null,
      wouldBlock: true,
    });
  });

  test('does not emit for a non-admin caller', async () => {
    const caller = createCaller(ctxFor({ user: defineTestUser({ is_admin: false }) }));

    await expect(caller.ping()).rejects.toThrow();

    expect(events).toHaveLength(0);
  });
});

describe('adminProcedure admin network allowlist', () => {
  const originalVercel = process.env.VERCEL;
  const originalNetworks = process.env.ADMIN_ALLOWED_NETWORKS;

  beforeEach(() => {
    process.env.VERCEL = '1';
    process.env.ADMIN_ALLOWED_NETWORKS = '203.0.113.0/24';
    resetAdminNetworkConfigForTest();
  });

  afterEach(() => {
    if (originalVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalVercel;
    if (originalNetworks === undefined) delete process.env.ADMIN_ALLOWED_NETWORKS;
    else process.env.ADMIN_ALLOWED_NETWORKS = originalNetworks;
    resetAdminNetworkConfigForTest();
  });

  async function adminCallerFrom(headersList: Headers) {
    return createCaller(
      ctxFor({ user: await insertTestUser({ is_admin: true }), credential: 'session', headersList })
    );
  }

  test('refuses an admin outside the allowlist on Vercel with FORBIDDEN', async () => {
    const caller = await adminCallerFrom(
      new Headers({ 'x-vercel-forwarded-for': '198.51.100.1', 'x-forwarded-for': '203.0.113.7' })
    );

    const error = await caller.ping().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('WARP') });
    expect(events).toHaveLength(0);
  });

  test('lets an admin inside the allowlist through', async () => {
    const caller = await adminCallerFrom(new Headers({ 'x-vercel-forwarded-for': '203.0.113.7' }));

    await expect(caller.ping()).resolves.toBe('ok');
  });

  test('emits one denied privileged_access event for a bearer admin refused by the network', async () => {
    const caller = createCaller(
      ctxFor({
        user: defineTestUser({ is_admin: true }),
        authViaToken: true,
        ip: '192.0.2.9',
        headersList: new Headers({
          'x-vercel-forwarded-for': '198.51.100.1',
          'x-forwarded-for': '192.0.2.9',
        }),
      })
    );

    await expect(caller.ping()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'privileged_access',
      outcome: 'denied',
      ip: '198.51.100.1',
    });
  });

  test('records a null address, not ctx.ip, when the trusted header is missing', async () => {
    // `ctx.ip` falls back to the client-settable x-forwarded-for.
    const caller = createCaller(
      ctxFor({
        user: defineTestUser({ is_admin: true }),
        authViaToken: true,
        ip: '203.0.113.7',
        headersList: new Headers({ 'x-forwarded-for': '203.0.113.7' }),
      })
    );

    await expect(caller.ping()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'privileged_access', outcome: 'denied', ip: null });
  });

  test('keeps the non-admin refusal for a non-admin outside the allowlist', async () => {
    const caller = createCaller(
      ctxFor({
        user: defineTestUser({ is_admin: false }),
        headersList: new Headers({ 'x-vercel-forwarded-for': '198.51.100.1' }),
      })
    );

    await expect(caller.ping()).rejects.toMatchObject({ message: 'Admin access required' });
  });
});

describe('adminProcedure origin check', () => {
  const originRouter = createTRPCRouter({
    write: adminProcedure
      .meta({ adminAudit: { kind: 'exempt', reason: 'origin check fixture' } })
      .mutation(() => 'ok'),
  });
  const createOriginCaller = createCallerFactory(originRouter);

  /** A staff browser session whose mutation arrived over HTTP POST, as `proxy.ts` stamps it. */
  async function postCallerWith(headers: Record<string, string>) {
    return createOriginCaller(
      ctxFor({
        user: await insertTestUser({ is_admin: true }),
        credential: 'session',
        headersList: new Headers({ 'x-http-method': 'POST', ...headers }),
      })
    );
  }

  test.each([
    ['a sibling origin', { origin: 'https://evil.kilo.test' }],
    ['a same-site page without Origin', { 'sec-fetch-site': 'same-site' }],
    ['neither Origin nor Fetch Metadata', {}],
  ])('refuses a POST mutation from %s', async (_label, headers) => {
    const caller = await postCallerWith(headers);

    const error = await caller.write().catch((caught: unknown) => caught);

    expect(staffRefusalKind(error)).toBe('cross_origin');
  });

  test.each([
    ['the app Origin', { origin: APP_URL }],
    ['Sec-Fetch-Site same-origin', { 'sec-fetch-site': 'same-origin' }],
  ])('admits a POST mutation carrying %s', async (_label, headers) => {
    const caller = await postCallerWith(headers);

    await expect(caller.write()).resolves.toBe('ok');
  });

  test.each([
    ['no method stamp', { cookie: 'session=fixture' }],
    ['a safe method stamp', { 'x-http-method': 'GET', cookie: 'session=fixture' }],
  ])('refuses a cross-site mutation whose request carries %s', async (_label, headers) => {
    const caller = createOriginCaller(
      ctxFor({
        user: await insertTestUser({ is_admin: true }),
        credential: 'session',
        headersList: new Headers({ ...headers, 'sec-fetch-site': 'cross-site' }),
      })
    );

    const error = await caller.write().catch((caught: unknown) => caught);

    expect(staffRefusalKind(error)).toBe('cross_origin');
  });
});

describe('baseProcedure CSRF origin check', () => {
  const csrfRouter = createTRPCRouter({
    write: baseProcedure.mutation(() => 'ok'),
    read: baseProcedure.query(() => 'ok'),
  });
  const createCsrfCaller = createCallerFactory(csrfRouter);

  function callerWith(overrides: Partial<TRPCContext>) {
    return createCsrfCaller(ctxFor({ user: defineTestUser({}), ...overrides }));
  }

  test.each([
    ['a sibling origin', { origin: 'https://evil.kilo.test' }],
    ['a same-site page without Origin', { 'sec-fetch-site': 'same-site' }],
    ['neither Origin nor Fetch Metadata', {}],
  ])('refuses a cookie-session mutation from %s', async (_label, headers) => {
    const caller = callerWith({
      credential: 'session',
      headersList: new Headers({ 'x-http-method': 'POST', cookie: 's=1', ...headers }),
    });

    await expect(caller.write()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test.each([
    ['the app Origin', { origin: APP_URL }],
    ['Sec-Fetch-Site same-origin', { 'sec-fetch-site': 'same-origin' }],
  ])('admits a cookie-session mutation carrying %s', async (_label, headers) => {
    const caller = callerWith({
      credential: 'session',
      headersList: new Headers({ 'x-http-method': 'POST', cookie: 's=1', ...headers }),
    });

    await expect(caller.write()).resolves.toBe('ok');
  });

  test('a bearer mutation is unaffected', async () => {
    const caller = callerWith({
      credential: 'human_bearer',
      authViaToken: true,
      headersList: new Headers({ 'x-http-method': 'POST', origin: 'https://evil.kilo.test' }),
    });

    await expect(caller.write()).resolves.toBe('ok');
  });

  test('an in-process caller is unaffected', async () => {
    const caller = callerWith({ credential: 'session' });

    await expect(caller.write()).resolves.toBe('ok');
  });

  test('a cookie-session query is unaffected', async () => {
    const caller = callerWith({
      credential: 'session',
      headersList: new Headers({
        'x-http-method': 'GET',
        cookie: 's=1',
        origin: 'https://evil.kilo.test',
      }),
    });

    await expect(caller.read()).resolves.toBe('ok');
  });
});

describe('staffRefusalKind for issuer session refusals', () => {
  test.each([
    [{ kind: 'session_ended' } as const, 'UNAUTHORIZED', 'session_ended'],
    [
      { kind: 'session_unavailable', retryAfterSeconds: 7 } as const,
      'SERVICE_UNAVAILABLE',
      'session_unavailable',
    ],
  ])('names %j and keeps its %s status', (refusal, code, kind) => {
    const error = staffRefusalTrpcError(refusal);

    expect(error.code).toBe(code);
    expect(staffRefusalKind(error)).toBe(kind);
  });

  test('does not claim an ordinary sign-out or outage of the request context', () => {
    expect(staffRefusalKind(new TRPCError({ code: 'UNAUTHORIZED' }))).toBeNull();
    expect(staffRefusalKind(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }))).toBeNull();
  });
});

describe('baseProcedure audit context', () => {
  test('publishes the procedure path and type so elevations inside a resolver are attributable', async () => {
    const caller = createCaller(
      ctxFor({ user: defineTestUser({ is_admin: true }), ip: '203.0.113.7' })
    );

    await expect(caller.bypass()).resolves.toBe('ok');

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      surface: 'trpc',
      kind: 'kilo_admin_elevation',
      route: 'bypass',
      method: 'mutation',
      ip: '203.0.113.7',
      reason: 'cli_session_cross_org_query',
      target: '*',
    });
  });
});

describe('requireStaffAuthority', () => {
  const setStepUpEnabled = (enabled: boolean) => {
    setAdminStepUpEnabledForTest(enabled);
  };

  const orgTarget = { kind: 'organization', id: 'org-1' } as const;

  const staffRouter = createTRPCRouter({
    twice: baseProcedure.query(async ({ ctx }) => {
      const first = await requireStaffAuthority(ctx, {
        actionClass: 'support_read',
        target: orgTarget,
      });
      const second = await requireStaffAuthority(ctx, {
        actionClass: 'support_read',
        target: orgTarget,
      });
      return { same: first === second, user: first.user.id };
    }),
    claimSet: baseProcedure.query(({ ctx }) => ctx.stepUpClaims !== undefined),
    checked: baseProcedure.input(z.object({ allow: z.boolean() })).query(async ({ ctx, input }) => {
      const checkedRows: string[] = [];
      const authorize = async (currentUser: { id: string }) => {
        checkedRows.push(currentUser.id);
        if (!input.allow) throw new TRPCError({ code: 'NOT_FOUND', message: 'No support grant' });
      };
      const first = await requireStaffAuthority(ctx, {
        actionClass: 'support_write',
        target: orgTarget,
        authorize,
      });
      const second = await requireStaffAuthority(ctx, {
        actionClass: 'support_write',
        target: orgTarget,
        authorize,
      });
      return { checkedRows, same: first === second };
    }),
    insideAdmin: adminProcedure.query(async ({ ctx }) => {
      const covered = await requireStaffAuthority(ctx, {
        actionClass: 'platform_read',
        target: { kind: 'none', id: null },
      });
      const bound = await requireStaffAuthority(ctx, {
        actionClass: 'support_write',
        target: orgTarget,
      });
      return { covered: covered === ctx.adminAdmission, bound: bound === ctx.adminAdmission };
    }),
  });
  const createStaffCaller = createCallerFactory(staffRouter);

  beforeEach(() => {
    setStepUpEnabled(false);
  });

  afterEach(() => {
    setAdminStepUpEnabledForTest(undefined);
  });

  test('admits an admin browser session once per procedure call and action', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = createStaffCaller(ctxFor({ user: admin, credential: 'session' }));

    await expect(caller.twice()).resolves.toEqual({ same: true, user: admin.id });
  });

  test('gives each procedure call its own claim set, and none to an ordinary caller', async () => {
    const admin = await insertTestUser({ is_admin: true });

    await expect(
      createStaffCaller(ctxFor({ user: admin, credential: 'session' })).claimSet()
    ).resolves.toBe(true);
    await expect(
      createStaffCaller(ctxFor({ user: defineTestUser({ is_admin: false }) })).claimSet()
    ).resolves.toBe(false);
  });

  test('reuses the adminProcedure admission only for the action and target it covers', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = createStaffCaller(ctxFor({ user: admin, credential: 'session' }));

    await expect(caller.insideAdmin()).resolves.toEqual({ covered: true, bound: false });
  });

  test('refuses a bearer caller and a context without a credential', async () => {
    const admin = await insertTestUser({ is_admin: true });

    for (const ctx of [
      ctxFor({ user: admin, credential: 'human_bearer', authViaToken: true }),
      ctxFor({ user: admin }),
    ]) {
      await expect(createStaffCaller(ctx).twice()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
      });
    }
  });

  test('runs the caller check on every call, also when the admission is reused', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = createStaffCaller(ctxFor({ user: admin, credential: 'session' }));

    await expect(caller.checked({ allow: true })).resolves.toEqual({
      checkedRows: [admin.id, admin.id],
      same: true,
    });
  });

  test('refuses a legacy session with no web session id before the caller check', async () => {
    setStepUpEnabled(true);
    const admin = await insertTestUser({ is_admin: true });

    // No web session id: no step-up proof could ever bind this session, so it never holds staff
    // authority, and the caller's own check is not reached.
    const caller = createStaffCaller(
      ctxFor({ user: admin, credential: 'session', webSessionId: undefined })
    );

    await expect(caller.checked({ allow: false })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'SESSION_UNBOUND' }),
    });
  });

  test('runs the caller check before the proof, so a refused check never reaches it', async () => {
    setStepUpEnabled(true);
    const admin = await insertTestUser({ is_admin: true });
    const caller = createStaffCaller(ctxFor({ user: admin, credential: 'session' }));

    await expect(caller.checked({ allow: false })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'No support grant',
    });
    const refusal = await caller.checked({ allow: true }).catch((error: unknown) => error);
    expect(staffRefusalKind(refusal)).toBe('step_up');
  });

  test('refuses, instead of asking for a second proof, an operation a measured decision does not cover', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const upstream = {
      user: admin,
      stepUp: {
        status: 'fresh' as const,
        method: 'webauthn_uv' as const,
        verifiedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      decision: {
        actionClass: 'support_write' as const,
        target: { kind: 'organization' as const, id: 'org-1' },
      },
    };
    const ctx = {
      user: admin,
      credential: 'session' as const,
      trpcPath: 'organizations.sso.addSsoDomain',
      trpcType: 'mutation',
      adminAdmission: upstream,
    };

    await expect(
      requireStaffAuthority(ctx, { actionClass: 'support_write', target: orgTarget })
    ).resolves.toBe(upstream);
    for (const params of [
      {
        actionClass: 'support_write' as const,
        target: { kind: 'organization' as const, id: 'org-2' },
      },
      { actionClass: 'support_read' as const, target: orgTarget },
      { actionClass: 'support_write' as const, target: orgTarget, route: 'organizations.other' },
    ]) {
      await expect(requireStaffAuthority(ctx, params)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This request was verified for a different operation',
      });
    }
  });

  test('refuses a non-admin before any read', async () => {
    const caller = createStaffCaller(
      ctxFor({ user: defineTestUser({ is_admin: false }), credential: 'session' })
    );

    await expect(caller.twice()).rejects.toMatchObject({ message: 'Admin access required' });
  });
});

describe('cloudAgentAuthorityMiddleware exact procedure allowlist', () => {
  const parentSessionId = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const childSessionId = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const messageId = 'msg_123456789abc123456789ABCDE';
  const user = defineTestUser({ id: 'oauth/scoped-middleware-owner' });
  const authority: CloudAgentAuthority = {
    version: 1,
    ownerId: user.id,
    parentSessionId,
    organizationId: null,
    authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };

  const promptPayload = {
    type: 'prompt' as const,
    prompt: 'bounded child task',
    mode: 'code',
    model: 'kilo/test-model',
  };
  const getMessageResultInput = {
    cloudAgentSessionId: childSessionId,
    messageId,
  };

  const scopedRouter = createTRPCRouter({
    cloudAgentNext: createTRPCRouter({
      getSession: baseProcedure
        .input(z.object({ cloudAgentSessionId: z.string() }).strict())
        .query(({ input }) => input),
      getMessageResult: baseProcedure
        .input(
          z
            .object({
              cloudAgentSessionId: z.string(),
              messageId: z.string(),
              expectedWorktreeId: z.string().optional(),
            })
            .strict()
        )
        .query(({ input }) => input),
      listChildSessions: baseProcedure
        .input(
          z
            .object({
              limit: z.number().int().min(1).max(50).optional(),
              cursor: z.uuid().optional(),
            })
            .strict()
        )
        .query(({ input }) => input),
      sendMessage: baseProcedure
        .input(
          z
            .object({
              cloudAgentSessionId: z.string(),
              messageId: z.string(),
              payload: z.discriminatedUnion('type', [
                z
                  .object({
                    type: z.literal('prompt'),
                    prompt: z.string(),
                    mode: z.string(),
                    model: z.string(),
                    variant: z.string().optional(),
                  })
                  .strict(),
                z
                  .object({
                    type: z.literal('command'),
                    command: z.string(),
                    arguments: z.string(),
                  })
                  .strict(),
              ]),
              autoCommit: z.boolean().optional(),
              expectedWorktreeId: z.string().optional(),
            })
            .strict()
        )
        .mutation(({ input }) => input),
      interruptSession: baseProcedure
        .input(z.object({ sessionId: z.string() }).strict())
        .mutation(({ input }) => input),
    }),
    models: createTRPCRouter({
      list: baseProcedure.query(() => 'models'),
    }),
    organizations: createTRPCRouter({
      cloudAgentNext: createTRPCRouter({
        getSession: baseProcedure
          .input(z.object({ cloudAgentSessionId: z.string(), organizationId: z.string() }).strict())
          .query(({ input }) => input),
        listChildSessions: baseProcedure
          .input(
            z
              .object({
                limit: z.number().int().min(1).max(50).optional(),
                cursor: z.uuid().optional(),
                organizationId: z.string(),
              })
              .strict()
          )
          .query(({ input }) => input),
      }),
    }),
  });

  const wrongKindRouter = createTRPCRouter({
    cloudAgentNext: createTRPCRouter({
      getSession: baseProcedure
        .input(z.object({ cloudAgentSessionId: z.string() }).strict())
        .mutation(({ input }) => input),
    }),
    models: createTRPCRouter({
      list: baseProcedure.mutation(() => 'models'),
    }),
  });

  const outsideAllowlistRouter = createTRPCRouter({
    models: createTRPCRouter({
      preferred: baseProcedure.query(() => 'preferred'),
    }),
    user: createTRPCRouter({
      getMe: baseProcedure.query(() => 'me'),
    }),
  });

  const scopedCaller = createCallerFactory(scopedRouter);
  const wrongKindCaller = createCallerFactory(wrongKindRouter);
  const outsideCaller = createCallerFactory(outsideAllowlistRouter);
  const context = (scope: CloudAgentAuthority | undefined) =>
    ctxFor({ user, cloudAgentAuthority: scope });

  test('allows the exact query and mutation procedures with matching kinds', async () => {
    const caller = scopedCaller(context(authority));
    await expect(
      caller.cloudAgentNext.getSession({ cloudAgentSessionId: childSessionId })
    ).resolves.toEqual({ cloudAgentSessionId: childSessionId });
    await expect(caller.cloudAgentNext.getMessageResult(getMessageResultInput)).resolves.toEqual(
      getMessageResultInput
    );
    await expect(caller.cloudAgentNext.listChildSessions({ limit: 5 })).resolves.toEqual({
      limit: 5,
    });
    await expect(
      caller.cloudAgentNext.sendMessage({
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: promptPayload,
      })
    ).resolves.toMatchObject({ payload: promptPayload });
    await expect(
      caller.cloudAgentNext.interruptSession({ sessionId: childSessionId })
    ).resolves.toEqual({ sessionId: childSessionId });
    await expect(caller.models.list()).resolves.toBe('models');
  });

  test('allows only strict empty models.list discovery for both scopes', async () => {
    const personal = scopedCaller(context(authority));
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const organization = scopedCaller(context({ ...authority, organizationId }));

    await expect(personal.models.list()).resolves.toBe('models');
    await expect(organization.models.list()).resolves.toBe('models');
    await expect((personal.models.list as (input: unknown) => Promise<unknown>)({})).resolves.toBe(
      'models'
    );
    for (const caller of [personal, organization]) {
      for (const input of [{ organizationId }, { extra: true }, null]) {
        await expect(
          (caller.models.list as (input: unknown) => Promise<unknown>)(input)
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
    }
  });

  test('denies other models procedures even when the name is adjacent', async () => {
    await expect(outsideCaller(context(authority)).models.preferred()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('denies a procedure whose registered kind does not match the authority kind', async () => {
    await expect(
      wrongKindCaller(context(authority)).cloudAgentNext.getSession({
        cloudAgentSessionId: childSessionId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(wrongKindCaller(context(authority)).models.list()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('denies procedures outside the authority allowlist', async () => {
    await expect(outsideCaller(context(authority)).user.getMe()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('denies a scoped command payload that the prompt-only schema rejects', async () => {
    await expect(
      scopedCaller(context(authority)).cloudAgentNext.sendMessage({
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: { type: 'command', command: 'review', arguments: '' },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('pins organization procedures to the signed organization', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const orgAuthority: CloudAgentAuthority = { ...authority, organizationId };
    const orgCaller = scopedCaller(context(orgAuthority));

    await expect(
      orgCaller.organizations.cloudAgentNext.getSession({
        cloudAgentSessionId: childSessionId,
        organizationId,
      })
    ).resolves.toEqual({ cloudAgentSessionId: childSessionId, organizationId });
    await expect(
      scopedCaller(context(authority)).organizations.cloudAgentNext.getSession({
        cloudAgentSessionId: childSessionId,
        organizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      orgCaller.organizations.cloudAgentNext.getSession({
        cloudAgentSessionId: childSessionId,
        organizationId: '22222222-2222-4222-8222-222222222222',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

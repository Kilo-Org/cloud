import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as KiloTokenAuthModule from '@kilocode/worker-utils/kilo-token-auth';
import {
  createUtsFixture,
  FIXTURE_BLOCKED_SUBJECT,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import type * as ValidateKiloTokenModule from '../validate-kilo-token.js';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import { router } from '../router/auth.js';
import { getSandboxSelectionOptions } from '../router/handlers/sandbox-selection.js';
import { createTrpcContext } from '../trpc-context.js';

vi.mock('../validate-kilo-token.js', async () => {
  const actual = await vi.importActual<typeof ValidateKiloTokenModule>('../validate-kilo-token.js');
  return {
    ...actual,
    validateKiloToken: vi.fn(),
  };
});

vi.mock('@kilocode/worker-utils/kilo-token-auth', async importActual => {
  const actual = await importActual<typeof KiloTokenAuthModule>();
  return { ...actual, findKiloUserPepper: vi.fn() };
});

const admitsInteractiveOrganizationCredential = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential,
}));

vi.mock('../logger.js', () => {
  const logger = {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
    withTags: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  logger.withTags.mockReturnValue(logger);
  return {
    logger,
    withLogTags: async (_tags: unknown, fn: () => Promise<unknown>) => fn(),
    WithLogTags:
      () =>
      (
        _target: unknown,
        _propertyKey: string,
        descriptor: PropertyDescriptor
      ): PropertyDescriptor =>
        descriptor,
  };
});

const { membership, offers } = vi.hoisted(() => ({ membership: vi.fn(), offers: vi.fn() }));
vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));
vi.mock('../router/handlers/organization-membership.js', () => ({
  assertOrganizationMembership: membership,
}));
vi.mock('../sandbox-selection.js', () => ({
  getSandboxSelectionCapabilities: offers,
  getSandboxSelectionSnapshot: async (
    env: unknown,
    owner: { userId: string; orgId?: string },
    options?: { capability?: 'review' | 'remediation' }
  ) => ({
    capabilities: await offers(env, owner, options),
    owner,
    ...(options?.capability === undefined ? {} : { capability: options.capability }),
  }),
}));
const { authMiddleware, clearScopedAdmissionCaches, sessionReaderResourceMetadata } =
  await import('./auth.js');
const { validateKiloToken } = await import('../validate-kilo-token.js');

describe('UTS allocation-offers admission', () => {
  const fixture = createUtsFixture();
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const claims = {
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:allocation-offers.read',
    sub: 'current-app-user',
    client_id: 'kilo-web',
    org: organizationId,
  };
  const mint = async (overrides: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({ ...claims, ...overrides });

  beforeEach(() => {
    clearScopedAdmissionCaches();
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
  });

  async function request(
    token: string,
    {
      path = '/trpc/getSandboxSelectionOptions',
      method = 'GET',
      overrides = {},
    }: {
      path?: string;
      method?: string;
      overrides?: Partial<Env>;
    } = {}
  ) {
    const secret = { get: vi.fn(async () => 'synthetic-legacy-secret') };
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c =>
      c.json({
        offers: c.get('utsAllocationOffersUserId'),
        offersOrg: c.get('utsAllocationOffersOrganizationId'),
        scopedOrg: c.get('utsSessionReaderOrganizationId'),
        scoped: c.get('utsSessionReaderUserId'),
        userId: c.get('userId'),
      })
    );
    const pending: Promise<unknown>[] = [];
    const env = {
      NEXTAUTH_SECRET: secret,
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      ...overrides,
    } as Env;
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}` } },
      env,
      {
        waitUntil: promise => void pending.push(promise),
        props: {},
        passThroughOnException() {},
      }
    );
    await Promise.allSettled(pending);
    return { response, secret };
  }

  it('admits only the exact GET with one tenant-scoped token', async () => {
    const token = await mint();
    const { response, secret } = await request(token);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      offers: claims.sub,
      offersOrg: organizationId,
    });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
    expect(findKiloUserPepper).toHaveBeenCalledWith('postgres://fixture', claims.sub);
  });

  describe('forwarded mobile offers over HTTP', () => {
    const read = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
    const write = KILO_API_UTS_SCOPES.codeReviewsWrite;
    const input = { kilocodeOrganizationId: organizationId, capability: 'review' };
    const data = { enabled: true, options: [] };

    async function query(
      scope: string | null,
      target: object,
      org: string | null = organizationId
    ) {
      const server = new Hono<HonoContext>();
      server.use('/trpc/*', authMiddleware);
      server.use(
        '/trpc/*',
        trpcServer({
          router: router({ getSandboxSelectionOptions }),
          endpoint: '/trpc',
          createContext: createTrpcContext,
        })
      );
      const url = new URL('https://worker.test/trpc/getSandboxSelectionOptions');
      url.searchParams.set('input', JSON.stringify(target));
      const headers = new Headers();
      if (scope !== null) {
        const bearer = await mint({
          aud: 'kilo-api',
          client_id: 'kilo-mobile',
          scope,
          org: org ?? undefined,
        });
        headers.set('authorization', `Bearer ${bearer}`);
      }
      return server.request(
        url,
        { headers },
        {
          ENVIRONMENT: 'development',
          HYPERDRIVE: { connectionString: 'postgres://fixture' },
          UTS_FEED: (await fixture).feed,
        }
      );
    }

    it('rechecks live SSO before admitting a mobile organization grant', async () => {
      admitsInteractiveOrganizationCredential.mockResolvedValueOnce(false);
      expect((await query(read, input)).status).toBe(403);
      expect(membership).not.toHaveBeenCalled();
      expect(offers).not.toHaveBeenCalled();
    });

    it.each([read, write])('returns live review offers under %s', async scope => {
      offers.mockResolvedValueOnce(data);
      const response = await query(scope, input);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: { data } });
      expect(membership).toHaveBeenCalledWith(expect.anything(), claims.sub, organizationId);
      expect(offers).toHaveBeenCalledWith(
        expect.anything(),
        { userId: claims.sub, orgId: organizationId },
        expect.objectContaining({ capability: 'review' })
      );
      expect(validateKiloToken).not.toHaveBeenCalled();
    });

    it.each([
      ['anonymous', null, input, organizationId, 401],
      ['wrong scope', KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, input, organizationId, 403],
      ['personal grant', read, input, null, 403],
      ['missing tenant', read, {}, organizationId, 403],
      ['foreign tenant', read, input, '22222222-2222-4222-8222-222222222222', 403],
      [
        'general settings with review grant',
        write,
        { kilocodeOrganizationId: organizationId, repositoryType: 'github' },
        organizationId,
        403,
      ],
    ] as const)(
      'refuses %s before looking up offers',
      async (_label, scope, target, org, status) => {
        expect((await query(scope, target, org)).status).toBe(status);
        expect(membership).not.toHaveBeenCalled();
        expect(offers).not.toHaveBeenCalled();
      }
    );
  });

  it('accepts an organization message-result grant only on its own exact GET', async () => {
    const path = '/trpc/getMessageResult';
    const token = await mint({ scope: 'cloud-agent-next:org-message-result.read' });
    const allowed = await request(token, { path });
    expect(allowed.response.status).toBe(200);
    expect(await allowed.response.json()).toEqual({
      scoped: claims.sub,
      scopedOrg: organizationId,
      userId: claims.sub,
    });
    for (const [bearer, target, status] of [
      [token, { path, method: 'POST' }, 401],
      [token, { path: `${path},getSession?batch=1` }, 401],
      [token, { path: '/trpc/getSession' }, 403],
      [await mint(), { path }, 403],
      [
        await mint({ scope: 'cloud-agent-next:org-message-result.read', org: undefined }),
        { path },
        403,
      ],
    ] as const) {
      const refused = await request(bearer, target);
      expect(refused.response.status).toBe(status);
      expect(refused.secret.get).not.toHaveBeenCalled();
    }
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['scope', { scope: 'cloud-agent-next:sessions.read' }, 403],
    ['organization', { org: undefined }, 403],
    ['client', { client_id: 'kilo-cli' }, 403],
    ['session', { sid: undefined }, 401],
    ['actor', { act: { sub: 'workload' } }, 403],
    ['blocked subject', { sub: FIXTURE_BLOCKED_SUBJECT }, 401],
    ['audience', { aud: 'kilo-api' }, 403],
  ])('refuses a wrong %s before the legacy path', async (_name, overrides, status) => {
    const { response, secret } = await request(await mint(overrides));
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses a UTS bearer on a path the gate does not admit, before the legacy verifier', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const token = await mint();
    for (const options of [
      { method: 'POST' },
      { path: '/trpc/getSandboxSelectionOptions/' },
      { path: '/trpc/getSandboxSelectionOptions,getSession?batch=1' },
    ]) {
      const { response, secret } = await request(token, options);
      expect(response.status, JSON.stringify(options)).toBe(401);
      expect(secret.get).not.toHaveBeenCalled();
    }
    expect(validateKiloToken).not.toHaveBeenCalled();
    // A UTS bearer never downgrades on another reader's exact path.
    const elsewhere = await request(token, { path: '/trpc/getSession' });
    expect(elsewhere.response.status).toBe(403);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('refuses a UTS bearer before the legacy verifier, which also refuses it', async () => {
    vi.mocked(validateKiloToken).mockResolvedValueOnce({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const legacy = await request('legacy-fixture');
    expect(legacy.response.status).toBe(200);
    expect(await legacy.response.json()).toEqual({ userId: 'legacy' });

    // The real legacy verifier refuses the signed UTS bearer on its own signature check.
    const utsToken = await mint();
    const actual = await vi.importActual<typeof ValidateKiloTokenModule>(
      '../validate-kilo-token.js'
    );
    await expect(
      actual.validateKiloToken(`Bearer ${utsToken}`, {
        secret: 'synthetic-legacy-secret',
        connectionString: 'postgres://fixture',
      })
    ).resolves.toMatchObject({ success: false });
  });

  it('fails closed with no feed or on an app account refusal', async () => {
    const token = await mint();
    expect((await request(token, { overrides: { UTS_FEED: undefined } })).response.status).toBe(
      500
    );
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce(undefined);
    expect((await request(token)).response.status).toBe(401);
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce({ pepper: null, blocked: true });
    expect((await request(token)).response.status).toBe(401);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('advertises the offers scope', async () => {
    const app = new Hono<HonoContext>();
    app.get('/.well-known/oauth-protected-resource', sessionReaderResourceMetadata);
    const base = {
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
    } as Env;
    const advertised = await app.request(
      'https://worker.test/.well-known/oauth-protected-resource',
      {},
      base
    );
    expect(await advertised.json()).toMatchObject({
      scopes_supported: expect.arrayContaining([claims.scope]),
    });
  });
});

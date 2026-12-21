import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ServiceTokens } from '@kilocode/service-token-client';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import type * as GitHubEgressRouteModule from '@kilocode/worker-utils/github-egress-route';
import {
  clearGitHubEgressRouteCacheForTest,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';
import { createGitHubEgressRoutes, type GitHubEgressEnv } from './github-egress.js';

const routeMocks = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('@kilocode/worker-utils/github-egress-route', async importOriginal => {
  const actual = await importOriginal<typeof GitHubEgressRouteModule>();
  routeMocks.resolve.mockImplementation(actual.resolveGitHubEgressInstallationRoute);
  return { ...actual, resolveGitHubEgressInstallationRoute: routeMocks.resolve };
});

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const ORIGIN = 'https://egress.example.com';
const STS_TOKEN = 'synthetic-sts-token';

function issue(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token: STS_TOKEN,
      jti: 'jti-1',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function fakeDb(
  rows: () => { organizationId: string | null; enabled?: boolean | null }[],
  onSelect: () => void = () => {}
): GitHubEgressRouteDb {
  return {
    select: () => {
      onSelect();
      return {
        from: () => ({
          innerJoin: () => ({
            where: () => ({ orderBy: async () => rows() }),
          }),
        }),
      };
    },
  } as unknown as GitHubEgressRouteDb;
}

function fakeTokens(): ServiceTokens {
  return { get: vi.fn(async () => STS_TOKEN) };
}

function env(overrides: Partial<GitHubEgressEnv> = {}): GitHubEgressEnv {
  return {
    GITHUB_EGRESS_ORIGIN: ORIGIN,
    ...overrides,
  };
}

let logSpy: MockInstance<typeof console.log>;

beforeEach(() => {
  clearGitHubEgressRouteCacheForTest();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  routeMocks.resolve.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

function loggedLines(): Record<string, unknown>[] {
  return logSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

function routeFailures(): Record<string, unknown>[] {
  return loggedLines().filter(line => line.event === 'github_egress_route_failed');
}

describe('createGitHubEgressRoutes', () => {
  it('keeps a missing installation direct without reading the database', async () => {
    const db = fakeDb(
      () => {
        throw new Error('the database must not be read');
      },
      () => {
        throw new Error('the database must not be read');
      }
    );
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db,
      serviceTokens: { get: vi.fn() },
    });
    await expect(routes.forInstallation('')).resolves.toBeNull();
  });

  it('keeps an installation without an enabled organization direct', async () => {
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => []),
      serviceTokens: fakeTokens(),
      transport: vi.fn(),
    });
    await expect(routes.forInstallation('201')).resolves.toBeNull();
  });

  it('sends an enabled installation through the egress with its organization and STS token', async () => {
    const transport = vi.fn(async () => Response.json({ id: 101 }));
    const serviceTokens = fakeTokens();
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens,
      transport,
    });

    const githubFetch = await routes.forInstallation('202');
    if (githubFetch === null) throw new Error('Expected the shared route');

    const response = await githubFetch('https://api.github.com/repos/o/r?page=2', {
      headers: {
        Authorization: 'Bearer installation-token',
        Accept: 'application/vnd.github+json',
      },
    });
    expect(response.status).toBe(200);

    expect(transport).toHaveBeenCalledOnce();
    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.url).toBe(`${ORIGIN}/git-token-service/api.github.com/repos/o/r?page=2`);
    expect(request.headers.get('X-Kilo-Org')).toBe(ORGANIZATION);
    expect(request.headers.get('Kilo-Egress-Authorization')).toBe(`Bearer ${STS_TOKEN}`);
    expect(request.headers.get('Authorization')).toBe('Bearer installation-token');
    expect(serviceTokens.get).toHaveBeenCalledWith(
      { audience: 'github-egress-rest', scope: 'github-egress-rest:git-token-service' },
      undefined
    );

    expect(loggedLines()).toContainEqual(
      expect.objectContaining({
        event: 'github_egress_request',
        caller: 'git-token-service',
        host: 'api.github.com',
        method: 'GET',
        status: 200,
      })
    );
  });

  it('uses the legacy allowlist while the organization setting is off', async () => {
    const transport = vi.fn(async () => Response.json({ id: 102 }));
    const routes = createGitHubEgressRoutes(
      env({ GITHUB_EGRESS_ORG_IDS: ` ${ORGANIZATION} ` }),
      undefined,
      {
        db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: false }]),
        serviceTokens: fakeTokens(),
        transport,
      }
    );

    const githubFetch = await routes.forInstallation('210');
    if (githubFetch === null) throw new Error('Expected the shared route');

    const response = await githubFetch('https://api.github.com/repos/o/r', {
      headers: { Authorization: 'Bearer installation-token' },
    });
    expect(response.status).toBe(200);
    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.headers.get('X-Kilo-Org')).toBe(ORGANIZATION);
  });

  it('fails closed for an enabled installation with no origin', async () => {
    const routes = createGitHubEgressRoutes(env({ GITHUB_EGRESS_ORIGIN: '' }), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens: fakeTokens(),
      transport: vi.fn(),
    });
    await expect(routes.forInstallation('203')).rejects.toThrow(TypeError);
    expect(loggedLines()).toContainEqual({
      event: 'github_egress_client_failed',
      code: 'egress_invalid_configuration',
      duration_ms: 0,
    });
  });

  it('logs a refusal with a closed reason and never the token or header', async () => {
    const transport = vi.fn(
      async () =>
        new Response(null, {
          status: 401,
          headers: { 'Kilo-Egress-Refusal': 'egress_auth_rejected' },
        })
    );
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens: fakeTokens(),
      transport,
    });
    const githubFetch = await routes.forInstallation('204');
    if (githubFetch === null) throw new Error('Expected the shared route');

    await expect(
      githubFetch('https://api.github.com/repos/o/r', {
        headers: { Authorization: 'Bearer installation-token' },
      })
    ).rejects.toMatchObject({ reason: 'egress_auth_rejected' });

    const lines = loggedLines();
    const denied = lines.find(line => line.event === 'github_egress_denied');
    expect(denied).toMatchObject({
      reason: 'egress_auth_rejected',
      caller: 'git-token-service',
      host: 'api.github.com',
      status: 401,
    });
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(STS_TOKEN);
    expect(serialized).not.toContain('installation-token');
    expect(serialized).not.toContain('/repos/o/r');
  });

  it('passes the authorized recovery option to the shared resolver', async () => {
    routeMocks.resolve.mockImplementationOnce(async params => {
      expect(params.allowAuthenticationRecovery).toBe(true);
      return { route: 'shared', organizationId: ORGANIZATION };
    });
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens: fakeTokens(),
      transport: vi.fn(async () => Response.json({ id: 101 })),
    });

    await expect(
      routes.forInstallation('214', { allowAuthenticationRecovery: true })
    ).resolves.not.toBeNull();
    expect(routeMocks.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ allowAuthenticationRecovery: true })
    );
  });

  it('rejects a stalled route lookup at the caller deadline without contacting GitHub', async () => {
    const { promise, resolve } = Promise.withResolvers<{ route: 'direct'; organizationId: null }>();
    routeMocks.resolve.mockReturnValueOnce(promise);
    const transport = vi.fn();
    const serviceTokens = fakeTokens();
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => []),
      serviceTokens,
      transport,
    });
    const controller = new AbortController();
    const result = routes.forInstallation('220', { signal: controller.signal });
    const deadline = new DOMException('GitHub request timed out', 'TimeoutError');
    const rejection = expect(result).rejects.toBe(deadline);

    controller.abort(deadline);
    await rejection;
    resolve({ route: 'direct', organizationId: null });
    expect(serviceTokens.get).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('logs one closed code when the route query fails and keeps no raw error', async () => {
    const failure = new Error('synthetic route query detail');
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: {
        select: () => {
          throw failure;
        },
      } as unknown as GitHubEgressRouteDb,
      serviceTokens: fakeTokens(),
    });

    await expect(routes.forInstallation('215')).rejects.toBe(failure);
    expect(routeFailures()).toEqual([
      {
        event: 'github_egress_route_failed',
        caller: 'git-token-service',
        code: 'egress_route_source_unavailable',
      },
    ]);
    expect(JSON.stringify(loggedLines())).not.toContain('synthetic route query detail');
  });

  it('fails closed and logs one closed code when the installation query rejects', async () => {
    const failure = new Error('synthetic async route query detail');
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => {
        throw failure;
      }),
      serviceTokens: fakeTokens(),
    });

    await expect(routes.forInstallation('221')).rejects.toBe(failure);
    expect(routeFailures()).toEqual([
      {
        event: 'github_egress_route_failed',
        caller: 'git-token-service',
        code: 'egress_route_source_unavailable',
      },
    ]);
    expect(JSON.stringify(loggedLines())).not.toContain('synthetic async route query detail');
  });

  it('logs one closed code when the route database is not configured', async () => {
    const routes = createGitHubEgressRoutes({ GITHUB_EGRESS_ORIGIN: ORIGIN }, undefined, {
      serviceTokens: fakeTokens(),
    });

    await expect(routes.forInstallation('216')).rejects.toThrow('HYPERDRIVE');
    expect(routeFailures()).toEqual([
      {
        event: 'github_egress_route_failed',
        caller: 'git-token-service',
        code: 'egress_route_invalid_configuration',
      },
    ]);
  });

  it('logs one closed code when the STS binding is missing', async () => {
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      transport: vi.fn(async () => Response.json({ id: 101 })),
    });

    await expect(routes.forInstallation('217')).rejects.toThrow('STS');
    expect(routeFailures()).toEqual([
      {
        event: 'github_egress_route_failed',
        caller: 'git-token-service',
        code: 'egress_route_invalid_configuration',
      },
    ]);
  });

  it('shares one service-token client across route resolvers in the isolate', async () => {
    const mintTokens = vi.fn(async (request: MintRequest) => issue(request));
    const binding = { mintTokens };
    const transport = vi.fn(async () => Response.json({ id: 101 }));
    const first = createGitHubEgressRoutes(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env(),
        STS: binding,
      },
      undefined,
      {
        db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
        transport,
      }
    );
    const second = createGitHubEgressRoutes(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env(),
        STS: binding,
      },
      undefined,
      {
        db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
        transport,
      }
    );

    const firstFetch = await first.forInstallation('218');
    const secondFetch = await second.forInstallation('219');
    if (firstFetch === null || secondFetch === null) throw new Error('Expected the shared route');
    await firstFetch('https://api.github.com/repos/o/r');
    await secondFetch('https://api.github.com/repos/o/r');

    expect(mintTokens).toHaveBeenCalledOnce();
    expect(mintTokens).toHaveBeenCalledWith(
      {
        tokens: [{ audience: 'github-egress-rest', scope: 'github-egress-rest:git-token-service' }],
      },
      expect.any(String)
    );
  });
});

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type * as ServiceTokenClientModule from '@kilocode/service-token-client';
import type { ServiceTokens } from '@kilocode/service-token-client';
import type * as GitHubEgressRouteModule from '@kilocode/worker-utils/github-egress-route';
import type { GitHubEgressInstallationDb } from '@kilocode/worker-utils/github-egress-route';
import { createGitHubEgressRoutes, type GitHubEgressEnv } from './github-egress.js';
import { testSts } from './sts-test-fixture';

const routeMocks = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('@kilocode/worker-utils/github-egress-route', async importOriginal => {
  const actual = await importOriginal<typeof GitHubEgressRouteModule>();
  routeMocks.resolve.mockImplementation(actual.resolveGitHubEgressInstallationRoute);
  return { ...actual, resolveGitHubEgressInstallationRoute: routeMocks.resolve };
});

const serviceTokensMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@kilocode/service-token-client', async importOriginal => ({
  ...(await importOriginal<typeof ServiceTokenClientModule>()),
  createWorkerServiceTokens: serviceTokensMock.create,
}));

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const OTHER_ORGANIZATION = '22222222-2222-4222-8222-22222222222b';
const ORIGIN = 'https://egress.example.com';
const STS_TOKEN = 'synthetic-sts-token';

function fakeDb(
  rows: () => { organizationId: string | null }[],
  onSelect: () => void = () => {}
): GitHubEgressInstallationDb {
  return {
    select: () => {
      onSelect();
      return { from: () => ({ innerJoin: () => ({ where: async () => rows() }) }) };
    },
  } as unknown as GitHubEgressInstallationDb;
}

function fakeTokens(): ServiceTokens {
  return { get: vi.fn(async () => STS_TOKEN) };
}

function env(overrides: Partial<GitHubEgressEnv> = {}): GitHubEgressEnv {
  return {
    GITHUB_EGRESS_ORG_IDS: ORGANIZATION,
    GITHUB_EGRESS_ORIGIN: ORIGIN,
    ...overrides,
  };
}

let logSpy: MockInstance<typeof console.log>;

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  routeMocks.resolve.mockClear();
  serviceTokensMock.create.mockReset();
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
  it('keeps every installation direct without an enrollment', async () => {
    const db = fakeDb(
      () => {
        throw new Error('the database must not be read');
      },
      () => {
        throw new Error('the database must not be read');
      }
    );
    const routes = createGitHubEgressRoutes({ GITHUB_EGRESS_ORG_IDS: '' }, undefined, {
      db,
      serviceTokens: { get: vi.fn() },
    });
    await expect(routes.forInstallation('123')).resolves.toBeNull();
    const blank = createGitHubEgressRoutes({ GITHUB_EGRESS_ORG_IDS: ' , ' }, undefined, {
      db,
      serviceTokens: { get: vi.fn() },
    });
    await expect(blank.forInstallation('123')).resolves.toBeNull();
  });

  it('keeps an installation of an unenrolled organization direct', async () => {
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => [{ organizationId: OTHER_ORGANIZATION }]),
      serviceTokens: fakeTokens(),
      transport: vi.fn(),
    });
    await expect(routes.forInstallation('201')).resolves.toBeNull();
  });

  it('sends an enrolled installation through the egress with its organization and STS token', async () => {
    const transport = vi.fn(async () => Response.json({ id: 101 }));
    const serviceTokens = fakeTokens();
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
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

  it('fails closed for an enrolled installation with no origin', async () => {
    const routes = createGitHubEgressRoutes(env({ GITHUB_EGRESS_ORIGIN: '' }), undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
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
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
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
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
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

  it('logs one closed code when the enrollment query fails and keeps no raw error', async () => {
    const failure = new Error('synthetic enrollment query detail');
    const routes = createGitHubEgressRoutes(env(), undefined, {
      db: {
        select: () => {
          throw failure;
        },
      } as unknown as GitHubEgressInstallationDb,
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
    expect(JSON.stringify(loggedLines())).not.toContain('synthetic enrollment query detail');
  });

  it('logs one closed code when the enrollment database is not configured', async () => {
    const routes = createGitHubEgressRoutes(
      { GITHUB_EGRESS_ORG_IDS: ORGANIZATION, GITHUB_EGRESS_ORIGIN: ORIGIN },
      undefined,
      { serviceTokens: fakeTokens() }
    );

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
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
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
    const client = { get: vi.fn(async () => STS_TOKEN) };
    serviceTokensMock.create.mockReturnValue(client);
    const binding = testSts({});
    const transport = vi.fn(async () => Response.json({ id: 101 }));
    const first = createGitHubEgressRoutes({ ...env(), STS: binding }, undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
      transport,
    });
    const second = createGitHubEgressRoutes({ ...env(), STS: binding }, undefined, {
      db: fakeDb(() => [{ organizationId: ORGANIZATION }]),
      transport,
    });

    const firstFetch = await first.forInstallation('218');
    const secondFetch = await second.forInstallation('219');
    if (firstFetch === null || secondFetch === null) throw new Error('Expected the shared route');
    await firstFetch('https://api.github.com/repos/o/r');
    await secondFetch('https://api.github.com/repos/o/r');

    expect(serviceTokensMock.create).toHaveBeenCalledOnce();
    expect(serviceTokensMock.create).toHaveBeenCalledWith(binding);
    expect(client.get).toHaveBeenCalledTimes(2);
  });
});

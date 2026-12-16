import type { ServiceTokens } from '@kilocode/service-token-client';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';
import {
  clearGitHubEgressRouteCacheForTest,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';
import { createGitHubEgressWeb, GITHUB_EGRESS_ROUTE_FAILED_EVENT } from './egress';

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const ORIGIN = 'https://egress.example.com';
const STS_TOKEN = 'synthetic-sts-token';
const GITHUB_TOKEN = 'synthetic-installation-token';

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
  return { get: jest.fn(async () => STS_TOKEN) };
}

function env(overrides: Record<string, string | undefined> = {}) {
  return { GITHUB_EGRESS_ORIGIN: ORIGIN, ...overrides };
}

let logSpy: jest.SpyInstance;

beforeEach(() => {
  clearGitHubEgressRouteCacheForTest();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

function loggedLines(): Record<string, unknown>[] {
  return logSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

describe('createGitHubEgressWeb', () => {
  it('keeps a missing installation direct and never reads the database', async () => {
    let reads = 0;
    const egress = createGitHubEgressWeb({
      env: env(),
      db: fakeDb(
        () => {
          reads += 1;
          return [];
        },
        () => {
          reads += 1;
        }
      ),
      serviceTokens: fakeTokens(),
    });

    await expect(egress.forInstallation(undefined)).resolves.toBeNull();
    await expect(egress.forInstallation('')).resolves.toBeNull();
    expect(reads).toBe(0);
  });

  it('keeps an installation without an enabled organization direct', async () => {
    const egress = createGitHubEgressWeb({
      env: env(),
      db: fakeDb(() => []),
      serviceTokens: fakeTokens(),
      transport: jest.fn(),
    });

    await expect(egress.forInstallation('201')).resolves.toBeNull();
  });

  it('sends an enabled installation through the egress with its organization and web scope', async () => {
    const transport = jest.fn(async () => Response.json({ id: 101 }));
    const egress = createGitHubEgressWeb({
      env: env(),
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens: fakeTokens(),
      transport,
    });

    const githubFetch = await egress.forInstallation('202');
    if (githubFetch === null) throw new Error('Expected the shared route');

    const response = await githubFetch('https://api.github.com/repos/o/r', {
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}` },
    });
    expect(response.status).toBe(200);

    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.url).toBe(`${ORIGIN}/web/api.github.com/repos/o/r`);
    expect(request.headers.get('X-Kilo-Org')).toBe(ORGANIZATION);
    expect(request.headers.get('Kilo-Egress-Authorization')).toBe(`Bearer ${STS_TOKEN}`);
    expect(request.headers.get('Authorization')).toBe(`Bearer ${GITHUB_TOKEN}`);
    expect(loggedLines()).toContainEqual(
      expect.objectContaining({
        event: 'github_egress_request',
        caller: 'web',
        host: 'api.github.com',
        status: 200,
      })
    );
  });

  it('uses the legacy allowlist while the organization setting is off', async () => {
    const transport = jest.fn(async () => Response.json({ id: 102 }));
    const egress = createGitHubEgressWeb({
      env: env({ GITHUB_EGRESS_ORG_IDS: ` ${ORGANIZATION} ` }),
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: false }]),
      serviceTokens: fakeTokens(),
      transport,
    });

    const githubFetch = await egress.forInstallation('209');
    if (githubFetch === null) throw new Error('Expected the shared route');

    const response = await githubFetch('https://api.github.com/repos/o/r', {
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}` },
    });
    expect(response.status).toBe(200);
    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.headers.get('X-Kilo-Org')).toBe(ORGANIZATION);
  });

  it('fails closed for an enabled installation with no origin', async () => {
    const egress = createGitHubEgressWeb({
      env: env({ GITHUB_EGRESS_ORIGIN: '' }),
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens: fakeTokens(),
    });

    await expect(egress.forInstallation('203')).rejects.toThrow(TypeError);
    expect(loggedLines()).toContainEqual(
      expect.objectContaining({
        event: 'github_egress_client_failed',
        code: 'egress_invalid_configuration',
      })
    );
  });

  it('fails closed when the deployment has no usable STS issuer', async () => {
    const egress = createGitHubEgressWeb({
      env: env({ STS_URL: '' }),
      runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
    });

    await expect(egress.forInstallation('207')).rejects.toThrow('STS_URL');
    expect(loggedLines()).toContainEqual({
      event: GITHUB_EGRESS_ROUTE_FAILED_EVENT,
      caller: 'web',
      code: 'egress_route_invalid_configuration',
    });
  });

  it('logs one closed code when the route lookup fails', async () => {
    const failure = new Error('synthetic route query detail');
    const egress = createGitHubEgressWeb({
      env: env(),
      db: {
        select: () => {
          throw failure;
        },
      } as unknown as GitHubEgressRouteDb,
      serviceTokens: fakeTokens(),
    });

    await expect(egress.forInstallation('204')).rejects.toBe(failure);
    expect(loggedLines()).toContainEqual({
      event: GITHUB_EGRESS_ROUTE_FAILED_EVENT,
      caller: 'web',
      code: 'egress_route_source_unavailable',
    });
    expect(JSON.stringify(loggedLines())).not.toContain('synthetic route query detail');
  });

  it('fails closed and logs one closed code when the installation query rejects', async () => {
    const failure = new Error('synthetic async route query detail');
    const egress = createGitHubEgressWeb({
      env: env(),
      db: fakeDb(() => {
        throw failure;
      }),
      serviceTokens: fakeTokens(),
    });

    await expect(egress.forInstallation('208')).rejects.toBe(failure);
    expect(loggedLines()).toContainEqual({
      event: GITHUB_EGRESS_ROUTE_FAILED_EVENT,
      caller: 'web',
      code: 'egress_route_source_unavailable',
    });
    expect(JSON.stringify(loggedLines())).not.toContain('synthetic async route query detail');
  });

  it('logs a refusal with a closed reason and never the token or path', async () => {
    const transport = jest.fn(
      async () =>
        new Response(null, {
          status: 401,
          headers: { 'Kilo-Egress-Refusal': 'egress_auth_rejected' },
        })
    );
    const egress = createGitHubEgressWeb({
      env: env(),
      db: fakeDb(() => [{ organizationId: ORGANIZATION, enabled: true }]),
      serviceTokens: fakeTokens(),
      transport,
    });
    const githubFetch = await egress.forInstallation('205');
    if (githubFetch === null) throw new Error('Expected the shared route');

    await expect(
      githubFetch('https://api.github.com/repos/o/r', {
        headers: { Authorization: `Bearer ${GITHUB_TOKEN}` },
      })
    ).rejects.toMatchObject({ reason: 'egress_auth_rejected' });

    const lines = loggedLines();
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'github_egress_denied',
        reason: 'egress_auth_rejected',
        caller: 'web',
        host: 'api.github.com',
        status: 401,
      })
    );
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(STS_TOKEN);
    expect(serialized).not.toContain(GITHUB_TOKEN);
    expect(serialized).not.toContain('/repos/o/r');
  });

  it('routes the Kilo organization when the origin is set', async () => {
    const transport = jest.fn(async () => Response.json({ id: 301 }));
    const egress = createGitHubEgressWeb({
      env: env(),
      serviceTokens: fakeTokens(),
      transport,
    });

    const githubFetch = await egress.forKiloOrganization();
    if (githubFetch === null) throw new Error('Expected the shared route');

    const response = await githubFetch('https://api.github.com/repos/Kilo-Org/kilocode/pulls', {
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}` },
    });
    expect(response.status).toBe(200);

    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.url).toBe(`${ORIGIN}/web/api.github.com/repos/Kilo-Org/kilocode/pulls`);
    expect(request.headers.get('X-Kilo-Org')).toBe(KILO_ORGANIZATION_ID);
    expect(request.headers.get('Authorization')).toBe(`Bearer ${GITHUB_TOKEN}`);
  });

  it('keeps the Kilo organization direct while the origin is unset', async () => {
    const egress = createGitHubEgressWeb({
      env: env({ GITHUB_EGRESS_ORIGIN: undefined }),
      serviceTokens: fakeTokens(),
    });

    await expect(egress.forKiloOrganization()).resolves.toBeNull();
  });

  it.each(['', '   '])(
    'fails closed for the Kilo organization when the origin is blank (%p)',
    async origin => {
      const transport = jest.fn();
      const egress = createGitHubEgressWeb({
        env: env({ GITHUB_EGRESS_ORIGIN: origin }),
        serviceTokens: fakeTokens(),
        transport,
      });

      await expect(egress.forKiloOrganization()).rejects.toThrow('GITHUB_EGRESS_ORIGIN is blank');
      expect(transport).not.toHaveBeenCalled();
      expect(loggedLines()).toContainEqual({
        event: GITHUB_EGRESS_ROUTE_FAILED_EVENT,
        caller: 'web',
        code: 'egress_route_invalid_configuration',
      });
    }
  );

  it('fails closed for the Kilo organization when the origin is set but unusable', async () => {
    const egress = createGitHubEgressWeb({
      env: env({ GITHUB_EGRESS_ORIGIN: 'not-a-url' }),
      serviceTokens: fakeTokens(),
    });

    await expect(egress.forKiloOrganization()).rejects.toThrow(TypeError);
  });
});

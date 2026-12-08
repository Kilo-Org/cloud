import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagerConfig } from '../../src/env';
import { InfisicalClient, type CrudEntry } from '../../src/infisical/client';
import { valueReferencesSecret } from '../../src/secret-crud/gates';
import { stubOfflineNetwork } from './manager';

const ACCESS_TOKEN = 'manager-access-token';

const CONFIG: ManagerConfig = {
  baseUrl: 'https://manager.sts-test.invalid',
  projectId: 'project-1',
  environmentSlug: 'staging',
  identityId: '49efdbc2-f186-4ae0-ba06-941d4b311b21',
  login: {
    issuer: 'sts',
    audience: 'https://manager.sts-test.invalid/identities/49efdbc2-f186-4ae0-ba06-941d4b311b21',
    subject: 'deploy-token',
  },
};

type Call = {
  method: string;
  url: URL;
  redirect: string | undefined;
  authorization: string | null;
};

/**
 * A stand-in manager that records every request and answers the login with `login` and every other
 * request with `answer`. It never follows a `location`: a client that forwarded the token would have
 * to make a second request, which shows in `calls`.
 */
function standInStep(
  answer: (call: Call) => Response,
  login: () => Response = () => Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 })
): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      url,
      redirect: init?.redirect,
      authorization: new Headers(init?.headers).get('authorization'),
    };
    calls.push(call);
    return url.pathname === '/api/v1/auth/jwt-auth/login' ? login() : answer(call);
  });
  return calls;
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 307, headers: { location } });
}

describe('InfisicalClient redirects', () => {
  afterEach(stubOfflineNetwork);

  it('refuses a login redirect without sending the JWT to its target', async () => {
    const calls = standInStep(
      () => redirectTo('https://elsewhere.test/api/v4/secrets'),
      () => redirectTo('https://elsewhere.test/login')
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    expect(await client.readFolder('/workloads', null)).toEqual({
      status: 'unreachable',
      detail: 'manager login failed with status 307',
      retryAfterMs: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe('manual');
    expect(calls[0]?.url.origin).toBe('https://manager.sts-test.invalid');
  });

  it('refuses a folder-read redirect instead of re-sending the access token', async () => {
    const calls = standInStep(() => redirectTo('https://elsewhere.test/api/v4/secrets'));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    expect(await client.readFolder('/workloads', null)).toEqual({
      status: 'unreachable',
      detail: 'manager read failed with status 307',
      retryAfterMs: null,
    });
    const [login, folder] = calls;
    expect(calls).toHaveLength(2);
    expect(login?.redirect).toBe('manual');
    expect(folder?.redirect).toBe('manual');
    expect(folder?.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(calls.every(call => call.url.origin === 'https://manager.sts-test.invalid')).toBe(true);
  });
});

describe('InfisicalClient write outcomes and login deadlines', () => {
  afterEach(stubOfflineNetwork);

  const write = (client: InfisicalClient) =>
    client.writeSecretForCrud({
      environmentSlug: 'production',
      folder: '/workloads/web',
      key: 'SOME_KEY',
      value: 'v',
      operation: 'update',
    });

  it('marks timed-out and 5xx mutations uncertain, and a 4xx confirmed', async () => {
    standInStep(() => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    const timedOut = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(timedOut)).resolves.toMatchObject({
      status: 'unreachable',
      uncertain: true,
    });

    standInStep(() => new Response(null, { status: 504 }));
    const gatewayTimeout = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(gatewayTimeout)).resolves.toMatchObject({
      status: 'unreachable',
      uncertain: true,
    });

    standInStep(() => new Response(null, { status: 400 }));
    const answered = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(answered)).resolves.toMatchObject({
      status: 'unreachable',
      uncertain: false,
    });
  });

  it('a caller joining a shared pending login keeps its own deadline', async () => {
    const slowLogin = (async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
    }) as unknown as () => Response;
    standInStep(() => Response.json({ secrets: [] }), slowLogin);
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    const first = client.readFolder('/workloads', null);
    const scan = client.scanForDelete({
      targetEnvironmentSlug: 'production',
      targetFolder: '/shared',
      isReference: () => false,
      deadlineMs: Date.now() + 30,
    });
    await expect(scan).resolves.toEqual({
      status: 'unreachable',
      detail: 'manager operation deadline exceeded',
    });
    // The shared login itself was never cancelled: the first caller still completes.
    await expect(first).resolves.toMatchObject({ status: 'fresh' });
  });
});

describe('InfisicalClient delete scan', () => {
  afterEach(stubOfflineNetwork);

  const TARGET = {
    targetEnvironmentSlug: 'production',
    targetFolder: '/shared',
    targetKey: 'TARGET_KEY',
  } as const;
  const isReference = (environmentSlug: string, entry: CrudEntry) =>
    valueReferencesSecret({
      entryEnvironmentSlug: environmentSlug,
      entry,
      targetEnvironmentSlug: TARGET.targetEnvironmentSlug,
      targetFolder: TARGET.targetFolder,
      targetKey: TARGET.targetKey,
    });

  type Row = { secretKey: string; secretValue: string; secretValueHidden?: boolean };
  type FakeImport = { importPath: string; slug: string; projectId: string };
  type Shape = {
    folders: Record<string, Record<string, string[]>>;
    secrets?: Record<string, Record<string, Row[]>>;
    imports?: Record<string, Record<string, FakeImport[]>>;
    failAt?: 'folders404' | 'foldersEmpty' | 'importsEmpty' | 'secrets404';
  };
  const baseShape = (): Shape => ({
    folders: {
      production: { '/': ['shared', 'ci'], '/shared': [], '/ci': ['minting'] },
      dev: { '/': ['workloads'], '/workloads': ['web'], '/workloads/web': [] },
    },
    secrets: {
      production: { '/shared': [{ secretKey: 'TARGET_KEY', secretValue: 'v' }] },
      dev: { '/workloads/web': [] },
    },
  });

  function scanWith(shape: Shape) {
    const calls = standInStep(call => {
      const env = call.url.searchParams.get('environment') ?? '';
      const path =
        call.url.searchParams.get('path') ?? call.url.searchParams.get('secretPath') ?? '';
      if (call.url.pathname === '/api/v1/projects/project-1') {
        return Response.json({
          project: { environments: Object.keys(shape.folders).map(slug => ({ slug })) },
        });
      }
      if (call.url.pathname === '/api/v1/folders') {
        if (shape.failAt === 'folders404' && path === '/workloads') {
          return Response.json({ error: 'NotFound' }, { status: 404 });
        }
        if (shape.failAt === 'foldersEmpty') return Response.json({});
        const names = shape.folders[env]?.[path] ?? [];
        return Response.json({ folders: names.map(name => ({ name })) });
      }
      if (call.url.pathname === '/api/v4/secrets') {
        if (shape.failAt === 'secrets404') {
          return Response.json({ error: 'SecretPathNotFound' }, { status: 404 });
        }
        const rows = (shape.secrets?.[env]?.[path] ?? []).map((row, index) => ({
          id: `${env}:${path}:${index}`,
          version: 1,
          type: 'shared',
          secretPath: path,
          secretValueHidden: false,
          updatedAt: '2026-12-01T00:00:00.000Z',
          ...row,
        }));
        return Response.json({ secrets: rows });
      }
      if (call.url.pathname === '/api/v2/secret-imports') {
        if (shape.failAt === 'importsEmpty') return Response.json({});
        const entries = (shape.imports?.[env]?.[path] ?? []).map(entry => ({
          importPath: entry.importPath,
          importEnv: { slug: entry.slug, projectId: entry.projectId },
        }));
        return Response.json({ secretImports: entries });
      }
      return Response.json({ error: 'unexpected' }, { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    return {
      calls,
      scan: client.scanForDelete({ ...TARGET, isReference, deadlineMs: Date.now() + 25_000 }),
    };
  }

  it('finds cross-environment references and imports, and never reads /ci/minting', async () => {
    const shape = baseShape();
    shape.secrets = {
      production: { '/shared': [{ secretKey: 'TARGET_KEY', secretValue: 'v' }] },
      dev: {
        '/workloads/web': [{ secretKey: 'ALIAS', secretValue: '${production.shared.TARGET_KEY}' }],
      },
    };
    shape.imports = {
      dev: {
        '/workloads/web': [{ importPath: '/shared/', slug: 'production', projectId: 'project-1' }],
      },
    };
    const { calls, scan } = scanWith(shape);
    await expect(scan).resolves.toEqual({
      status: 'fresh',
      referenced: true,
      imported: true,
      hidden: 0,
    });
    expect(calls.some(call => call.url.search.includes('minting'))).toBe(false);
  });

  it('an import from another project does not block the delete', async () => {
    const shape = baseShape();
    shape.imports = {
      dev: {
        '/workloads/web': [{ importPath: '/shared', slug: 'production', projectId: 'other' }],
      },
    };
    const { scan } = scanWith(shape);
    await expect(scan).resolves.toEqual({
      status: 'fresh',
      referenced: false,
      imported: false,
      hidden: 0,
    });
  });

  it('counts hidden values instead of scanning them as empty', async () => {
    const shape = baseShape();
    shape.secrets = {
      production: {
        '/shared': [{ secretKey: 'OTHER', secretValue: '', secretValueHidden: true }],
      },
    };
    const { scan } = scanWith(shape);
    await expect(scan).resolves.toMatchObject({ status: 'fresh', hidden: 1 });
  });

  it.each(['folders404', 'foldersEmpty', 'importsEmpty', 'secrets404'] as const)(
    'fails closed on %s',
    async failAt => {
      const shape = baseShape();
      shape.failAt = failAt;
      const { scan } = scanWith(shape);
      await expect(scan).resolves.toMatchObject({ status: 'unreachable' });
    }
  );

  it('fails closed when the shared deadline has already passed', async () => {
    standInStep(() => Response.json({}));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(
      client.scanForDelete({ ...TARGET, isReference, deadlineMs: Date.now() - 1 })
    ).resolves.toEqual({ status: 'unreachable', detail: 'manager operation deadline exceeded' });
  });
});

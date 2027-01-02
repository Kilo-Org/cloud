import { afterEach, describe, expect, it, vi } from 'vitest';
import { MINTING_FOLDER_PATH } from '@kilocode/sts-contracts';
import { MINTING_FOLDER } from '../../src/constants';
import type { ManagerConfig } from '../../src/env';
import { readBoundedJson } from '../../src/http-json';
import { InfisicalClient, type CrudEntry } from '../../src/infisical/client';
import { valueReferencesSecret } from '../../src/secret-crud/gates';
import { stubOfflineNetwork } from './manager';

const ACCESS_TOKEN = 'manager-access-token';

const CONFIG: ManagerConfig = {
  baseUrl: 'https://manager.sts-test.invalid',
  projectId: 'project-1',
  environmentSlug: 'development',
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

describe('readBoundedJson', () => {
  it('reports every failure reason without returning a value', async () => {
    const r = (body: BodyInit | null, headers?: HeadersInit) =>
      readBoundedJson(new Response(body, { headers }), 8);
    const broken = new ReadableStream({ pull: () => Promise.reject(new Error('broken')) });
    expect(await r('{}', { 'content-length': '99' })).toEqual({ ok: false, reason: 'too_large' });
    expect(await r(null)).toEqual({ ok: false, reason: 'missing_body' });
    expect(await r('nope')).toEqual({ ok: false, reason: 'invalid_json' });
    expect(await r(broken)).toEqual({ ok: false, reason: 'read_failed' });
  });
});

describe('InfisicalClient redirects', () => {
  it('refuses an oversized login body instead of parsing it', async () => {
    standInStep(
      () => Response.json({ secrets: [] }),
      () =>
        Response.json({
          accessToken: 'x'.repeat(70 * 1024),
          expiresIn: 600,
        })
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    expect(await client.readFolder('/workloads', null)).toEqual({
      status: 'unreachable',
      detail: 'manager login response did not match',
      retryAfterMs: null,
    });
  });

  it('refuses a metadata inventory past the aggregate entry ceiling', async () => {
    const entry = { id: 'i', secretKey: 'K', secretPath: '/', version: 1, type: 'shared' };
    standInStep(call =>
      call.url.pathname === '/api/v1/folders'
        ? Response.json({ folders: [] })
        : Response.json({ secrets: Array.from({ length: 50_001 }, () => entry) })
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    expect(await client.listMetadataForCrud('development')).toEqual({
      status: 'unreachable',
      detail: 'manager inventory too large',
    });
  });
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

  it('refuses a recursive result that cannot identify the folder of a secret', async () => {
    standInStep(() =>
      Response.json({
        secrets: [
          {
            id: 'key-1',
            secretKey: 'DUMMY_KEY',
            secretValue: 'dummy',
            version: 1,
            type: 'shared',
            secretValueHidden: false,
          },
        ],
      })
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    expect(await client.readFolder('/shared', null)).toMatchObject({ status: 'unreachable' });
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
      mutationOutcome: 'unknown',
    });

    standInStep(() => new Response(null, { status: 504 }));
    const gatewayTimeout = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(gatewayTimeout)).resolves.toMatchObject({
      status: 'unreachable',
      mutationOutcome: 'unknown',
    });

    standInStep(() => new Response(null, { status: 400 }));
    const answered = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(answered)).resolves.toMatchObject({
      status: 'unreachable',
      mutationOutcome: 'not_applied',
    });
  });

  it('does not send a mutation when login is unavailable', async () => {
    const calls = standInStep(
      () => new Response(null, { status: 500 }),
      () => new Response(null, { status: 504 })
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(client)).resolves.toMatchObject({
      status: 'unreachable',
      mutationOutcome: 'not_applied',
    });
    expect(calls.map(call => call.url.pathname)).toEqual(['/api/v1/auth/jwt-auth/login']);
  });

  it('classifies a definitive mutation authorization refusal as not applied', async () => {
    standInStep(() => new Response(null, { status: 403 }));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(client)).resolves.toMatchObject({
      status: 'unreachable',
      mutationOutcome: 'not_applied',
    });
  });

  it('classifies a mutation without a valid success reply as unknown', async () => {
    standInStep(() => Response.json({}));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(write(client)).resolves.toMatchObject({
      status: 'unreachable',
      mutationOutcome: 'unknown',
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

  it('a Worker-scope client never shares another caller\u2019s pending login', async () => {
    const held = Promise.withResolvers<Response>();
    let logins = 0;
    standInStep(
      () => Response.json({ secrets: [] }),
      () => {
        logins += 1;
        return (logins === 1
          ? held.promise
          : Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 })) as unknown as Response;
      }
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
      sharePendingLogin: false,
    });
    const first = client.readFolder('/workloads', null);
    await vi.waitFor(() => expect(logins).toBe(1));
    // The second caller runs its own login and completes while the first is held.
    const second = client.readFolder('/workloads', null);
    await expect(second).resolves.toMatchObject({ status: 'fresh' });
    expect(logins).toBe(2);
    // The first caller's own login fails; it neither joined nor stranded the second.
    held.resolve(new Response(null, { status: 500 }));
    await expect(first).resolves.toMatchObject({ status: 'unreachable' });
  });
});

describe('InfisicalClient token invalidation', () => {
  afterEach(stubOfflineNetwork);

  const loginSequence = (counter: { logins: number }) => () => {
    counter.logins += 1;
    return Response.json({ accessToken: `token-${counter.logins}`, expiresIn: 600 });
  };

  it.each([401, 403])(
    'keeps a newer token when a delayed %i response arrives for an older token',
    async status => {
      const stale = Promise.withResolvers<Response>();
      const staleStarted = Promise.withResolvers<void>();
      let staleSent = false;
      const counter = { logins: 0 };
      const calls = standInStep(call => {
        if (call.url.pathname !== '/api/v4/secrets') {
          return new Response(null, { status: 500 });
        }
        if (!staleSent) {
          staleSent = true;
          staleStarted.resolve();
          return stale.promise as unknown as Response;
        }
        if (call.authorization === 'Bearer token-1') {
          return new Response(null, { status: 401 });
        }
        return Response.json({ secrets: [] });
      }, loginSequence(counter));
      const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

      const staleRead = client.readFolder('/workloads', null);
      await staleStarted.promise;
      await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
        status: 'unreachable',
      });
      await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
        status: 'fresh',
      });
      expect(counter.logins).toBe(2);

      stale.resolve(new Response(null, { status }));
      await expect(staleRead).resolves.toMatchObject({ status: 'unreachable' });
      await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
        status: 'fresh',
      });
      expect(counter.logins).toBe(2);
      expect(calls.at(-1)?.authorization).toBe('Bearer token-2');
    }
  );

  it('does not evict a newer token when a delayed 403 arrives for a CRUD mutation', async () => {
    const stale = Promise.withResolvers<Response>();
    const staleStarted = Promise.withResolvers<void>();
    let staleSent = false;
    const counter = { logins: 0 };
    standInStep(call => {
      if (call.url.pathname.startsWith('/api/v4/secrets/')) {
        if (!staleSent) {
          staleSent = true;
          staleStarted.resolve();
          return stale.promise as unknown as Response;
        }
        return new Response(null, { status: 500 });
      }
      if (call.url.pathname !== '/api/v4/secrets') {
        return new Response(null, { status: 500 });
      }
      if (call.authorization === 'Bearer token-1') {
        return new Response(null, { status: 401 });
      }
      return Response.json({ secrets: [] });
    }, loginSequence(counter));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    const staleMutation = client.writeSecretForCrud({
      environmentSlug: 'production',
      folder: '/workloads',
      key: 'SOME_KEY',
      value: 'v',
      operation: 'update',
    });
    await staleStarted.promise;
    await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
      status: 'unreachable',
    });
    await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
      status: 'fresh',
    });
    expect(counter.logins).toBe(2);

    stale.resolve(new Response(null, { status: 403 }));
    await expect(staleMutation).resolves.toMatchObject({
      status: 'unreachable',
      mutationOutcome: 'not_applied',
    });
    await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
      status: 'fresh',
    });
    expect(counter.logins).toBe(2);
  });

  it('keeps a newer token for an in-flight delete scan when a delayed 403 arrives for an older token', async () => {
    const staleRead = Promise.withResolvers<Response>();
    const staleReadStarted = Promise.withResolvers<void>();
    const rootListing = Promise.withResolvers<Response>();
    const rootListingStarted = Promise.withResolvers<void>();
    let staleSent = false;
    let rootHeld = false;
    const counter = { logins: 0 };
    standInStep(call => {
      const auth = call.authorization;
      if (call.url.pathname === '/api/v4/secrets') {
        if (!staleSent) {
          staleSent = true;
          staleReadStarted.resolve();
          return staleRead.promise as unknown as Response;
        }
        if (auth === 'Bearer token-1') {
          return new Response(null, { status: 401 });
        }
        return Response.json({ secrets: [] });
      }
      if (call.url.pathname === '/api/v1/projects/project-1') {
        return Response.json({ project: { environments: [{ slug: 'production' }] } });
      }
      if (call.url.pathname === '/api/v1/folders') {
        if (!rootHeld) {
          rootHeld = true;
          rootListingStarted.resolve();
          return rootListing.promise as unknown as Response;
        }
        return Response.json({ folders: [] });
      }
      if (call.url.pathname === '/api/v2/secret-imports') {
        return Response.json({ secretImports: [] });
      }
      return new Response(null, { status: 500 });
    }, loginSequence(counter));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    const oldRead = client.readFolder('/workloads', null);
    await staleReadStarted.promise;
    await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
      status: 'unreachable',
    });

    const scan = client.scanForDelete({
      targetEnvironmentSlug: 'production',
      targetFolder: '/shared',
      isReference: () => false,
      deadlineMs: Date.now() + 25_000,
    });
    await rootListingStarted.promise;
    expect(counter.logins).toBe(2);

    staleRead.resolve(new Response(null, { status: 403 }));
    await expect(oldRead).resolves.toMatchObject({ status: 'unreachable' });
    rootListing.resolve(Response.json({ folders: [] }));

    await expect(scan).resolves.toEqual({
      status: 'fresh',
      referenced: false,
      imported: false,
      hidden: 0,
    });
    expect(counter.logins).toBe(2);
  });

  it('does not evict a newer token when two logins return the same token string', async () => {
    const login1 = Promise.withResolvers<Response>();
    const login2 = Promise.withResolvers<Response>();
    const login1Started = Promise.withResolvers<void>();
    const login2Started = Promise.withResolvers<void>();
    const heldRead = Promise.withResolvers<Response>();
    const heldReadStarted = Promise.withResolvers<void>();
    let heldSent = false;
    let loginCount = 0;
    standInStep(
      call => {
        if (call.url.pathname !== '/api/v4/secrets') {
          return new Response(null, { status: 500 });
        }
        if (call.url.searchParams.get('secretPath') === '/workloads' && !heldSent) {
          heldSent = true;
          heldReadStarted.resolve();
          return heldRead.promise as unknown as Response;
        }
        return Response.json({ secrets: [] });
      },
      () => {
        loginCount += 1;
        if (loginCount === 1) {
          login1Started.resolve();
          return login1.promise as unknown as Response;
        }
        if (loginCount === 2) {
          login2Started.resolve();
          return login2.promise as unknown as Response;
        }
        return Response.json({ accessToken: `later-${loginCount}`, expiresIn: 600 });
      }
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
      sharePendingLogin: false,
    });

    const requestA = client.readFolder('/workloads', null);
    await login1Started.promise;
    const requestB = client.readFolder('/ci', null);
    await login2Started.promise;

    login1.resolve(Response.json({ accessToken: 'same-token', expiresIn: 600 }));
    await heldReadStarted.promise;
    login2.resolve(Response.json({ accessToken: 'same-token', expiresIn: 600 }));
    await expect(requestB).resolves.toMatchObject({ status: 'fresh' });
    expect(loginCount).toBe(2);

    heldRead.resolve(new Response(null, { status: 403 }));
    await expect(requestA).resolves.toMatchObject({ status: 'unreachable' });
    await expect(client.readFolder('/ci', null)).resolves.toMatchObject({ status: 'fresh' });
    expect(loginCount).toBe(2);
  });

  it('refreshes an operation token rejected after another login replaced the shared cache', async () => {
    const loginA = Promise.withResolvers<Response>();
    const loginB = Promise.withResolvers<Response>();
    const loginAStarted = Promise.withResolvers<void>();
    const loginBStarted = Promise.withResolvers<void>();
    const rootFolders = Promise.withResolvers<Response>();
    const rootFoldersStarted = Promise.withResolvers<void>();
    const projectRead = Promise.withResolvers<Response>();
    const projectReadStarted = Promise.withResolvers<void>();
    let loginCount = 0;
    standInStep(
      call => {
        if (call.url.pathname === '/api/v4/secrets') {
          if (
            call.url.searchParams.get('recursive') === 'true' &&
            call.authorization?.endsWith('token-a')
          ) {
            return new Response(new ReadableStream({ cancel: () => Promise.resolve() }), {
              headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
            });
          }
          return call.authorization?.endsWith('token-b')
            ? Response.json({ secrets: [] })
            : new Response(null, { status: 401 });
        }
        if (call.url.pathname === '/api/v1/projects/project-1') {
          projectReadStarted.resolve();
          return projectRead.promise as unknown as Response;
        }
        if (call.url.pathname === '/api/v1/folders') {
          const path = call.url.searchParams.get('path') ?? '/';
          if (path === '/') {
            rootFoldersStarted.resolve();
            return rootFolders.promise as unknown as Response;
          }
          return call.authorization?.endsWith('token-b')
            ? Response.json({ folders: [] })
            : new Response(null, { status: 401 });
        }
        return new Response(null, { status: 500 });
      },
      () => {
        loginCount += 1;
        if (loginCount === 1) {
          loginAStarted.resolve();
          return loginA.promise as unknown as Response;
        }
        if (loginCount === 2) {
          loginBStarted.resolve();
          return loginB.promise as unknown as Response;
        }
        return Response.json({ accessToken: `token-${loginCount}`, expiresIn: 600 });
      }
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
      sharePendingLogin: false,
    });

    const operation = client.listMetadataForCrud('development');
    await loginAStarted.promise;
    const other = client.readFolder('/workloads', null);
    await loginBStarted.promise;

    loginA.resolve(Response.json({ accessToken: 'token-a', expiresIn: 600 }));
    await rootFoldersStarted.promise;
    const project = client.listProjectEnvironmentsForCrud();
    await projectReadStarted.promise;

    loginB.resolve(Response.json({ accessToken: 'token-b', expiresIn: 600 }));
    await expect(other).resolves.toMatchObject({ status: 'fresh' });

    projectRead.resolve(new Response(null, { status: 401 }));
    await expect(project).resolves.toMatchObject({ status: 'unreachable' });
    rootFolders.resolve(Response.json({ folders: [{ name: 'workloads' }] }));

    await expect(operation).resolves.toEqual({ status: 'fresh', secrets: [], hidden: 0 });
  });

  it('invalidates the active token on a 401 and logs in again', async () => {
    const counter = { logins: 0 };
    const calls = standInStep(call => {
      if (call.url.pathname !== '/api/v4/secrets') {
        return new Response(null, { status: 500 });
      }
      return call.authorization === 'Bearer token-1'
        ? new Response(null, { status: 401 })
        : Response.json({ secrets: [] });
    }, loginSequence(counter));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
      status: 'unreachable',
    });
    await expect(client.readFolder('/workloads', null)).resolves.toMatchObject({
      status: 'fresh',
    });
    expect(counter.logins).toBe(2);
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('InfisicalClient delete scan', () => {
  afterEach(stubOfflineNetwork);

  type ScanTarget = {
    targetEnvironmentSlug: string;
    targetFolder: string;
    targetKey: string;
  };
  const referenceTest =
    (target: ScanTarget) =>
    (environmentSlug: string, entry: CrudEntry): boolean =>
      valueReferencesSecret({
        entryEnvironmentSlug: environmentSlug,
        entry,
        targetEnvironmentSlug: target.targetEnvironmentSlug,
        targetFolder: target.targetFolder,
        targetKey: target.targetKey,
      });

  const TARGET = {
    targetEnvironmentSlug: 'production',
    targetFolder: '/shared',
    targetKey: 'TARGET_KEY',
  } as const;
  const isReference = referenceTest(TARGET);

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

  function scanWith(shape: Shape, target: ScanTarget = TARGET) {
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
      scan: client.scanForDelete({
        ...target,
        isReference: referenceTest(target),
        // Mirrors serve.ts: a folder that imports the target resolves the bare grammar
        // against the target's secrets in any environment.
        isRelativeTargetReference: (environmentSlug, entry) =>
          valueReferencesSecret({
            entryEnvironmentSlug: environmentSlug,
            entry,
            targetEnvironmentSlug: target.targetEnvironmentSlug,
            targetFolder: target.targetFolder,
            targetKey: target.targetKey,
            relativeToTargetFolder: true,
          }),
        deadlineMs: Date.now() + 25_000,
      }),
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

  it('an uninspected import inside the delete closure fails the scan closed', async () => {
    // The target folder imports a folder of another project: that template is never read,
    // so the target's own `${KEY}` resolution cannot be judged from this scan.
    const crossProject = baseShape();
    crossProject.imports = {
      production: {
        '/shared': [{ importPath: '/shared', slug: 'production', projectId: 'other' }],
      },
    };
    await expect(scanWith(crossProject).scan).resolves.toMatchObject({
      status: 'fresh',
      hidden: 1,
    });

    // `/ci/minting` is intentionally never read; a consumer importing it hides a template
    // that could name the target.
    const mintingTemplate = baseShape();
    mintingTemplate.imports = {
      production: {
        '/shared': [{ importPath: '/ci/minting', slug: 'production', projectId: 'project-1' }],
      },
    };
    const { calls, scan } = scanWith(mintingTemplate);
    await expect(scan).resolves.toMatchObject({ status: 'fresh', hidden: 1 });
    expect(calls.some(call => call.url.search.includes('minting'))).toBe(false);

    // The same edge one hop further out still rides the closure: the consumer imports a
    // template, and that template's `${KEY}` resolves against the consumer first.
    const chained = baseShape();
    chained.imports = {
      dev: {
        '/workloads/web': [
          { importPath: '/shared', slug: 'production', projectId: 'project-1' },
          { importPath: '/workloads', slug: 'dev', projectId: 'project-1' },
        ],
        '/workloads': [{ importPath: '/shared', slug: 'production', projectId: 'other' }],
      },
    };
    chained.folders.dev['/'] = ['workloads'];
    chained.folders.dev['/workloads'] = ['web'];
    await expect(scanWith(chained).scan).resolves.toMatchObject({
      status: 'fresh',
      imported: true,
      hidden: 1,
    });

    // Outside the closure the same two edges change nothing: an unrelated folder importing
    // another project or `/ci/minting` never blocks a delete it cannot reach.
    const unrelated = baseShape();
    unrelated.imports = {
      dev: {
        '/workloads': [
          { importPath: '/shared', slug: 'production', projectId: 'other' },
          { importPath: '/ci/minting', slug: 'production', projectId: 'project-1' },
        ],
      },
    };
    unrelated.folders.dev['/workloads'] = ['web'];
    await expect(scanWith(unrelated).scan).resolves.toEqual({
      status: 'fresh',
      referenced: false,
      imported: false,
      hidden: 0,
    });
  });

  it('counts a bare template only where an import chain reaches the target folder', async () => {
    const HOST = {
      targetEnvironmentSlug: 'production',
      targetFolder: '/shared',
      targetKey: 'HOST',
    } as const;
    const shape = (imports?: Shape['imports']) => {
      const next = baseShape();
      next.imports = imports;
      next.secrets = {
        production: { '/shared': [{ secretKey: 'HOST', secretValue: 'v' }] },
        // `${HOST}` names the entry's own folder unless that folder imports the target.
        dev: { '/workloads/web': [{ secretKey: 'ALIAS', secretValue: '${HOST}' }] },
      };
      return next;
    };
    // No import reaches /shared: the dev template names nothing the delete would break.
    await expect(scanWith(shape(), HOST).scan).resolves.toMatchObject({
      status: 'fresh',
      referenced: false,
    });
    // The dev folder imports production /shared: its `${HOST}` resolves to the delete target.
    await expect(
      scanWith(
        shape({
          dev: {
            '/workloads/web': [
              { importPath: '/shared/', slug: 'production', projectId: 'project-1' },
            ],
          },
        }),
        HOST
      ).scan
    ).resolves.toMatchObject({ status: 'fresh', referenced: true });
    // A chain: dev web imports production /workloads, which imports production /shared.
    const chained = shape({
      dev: {
        '/workloads/web': [
          { importPath: '/workloads', slug: 'production', projectId: 'project-1' },
        ],
      },
      production: {
        '/workloads': [{ importPath: '/shared', slug: 'production', projectId: 'project-1' }],
      },
    });
    chained.folders.production['/'] = [...(chained.folders.production['/'] ?? []), 'workloads'];
    chained.folders.production['/workloads'] = [];
    await expect(scanWith(chained, HOST).scan).resolves.toMatchObject({
      status: 'fresh',
      referenced: true,
    });
    // Production target folder imports the dev template folder: Infisical resolves the
    // imported template's bare `${HOST}` against production `/shared` first (Astra F7).
    const targetImportsDev = shape({
      production: {
        '/shared': [{ importPath: '/workloads/web', slug: 'dev', projectId: 'project-1' }],
      },
    });
    await expect(scanWith(targetImportsDev, HOST).scan).resolves.toMatchObject({
      status: 'fresh',
      referenced: true,
      imported: false,
    });
    // Negative: an unrelated production folder importing the dev template does NOT reach
    // `/shared`, so the delete of `/shared/HOST` must stay unblocked.
    const unrelatedImport = shape({
      production: {
        '/workloads': [{ importPath: '/workloads/web', slug: 'dev', projectId: 'project-1' }],
      },
    });
    unrelatedImport.folders.production['/'] = [
      ...(unrelatedImport.folders.production['/'] ?? []),
      'workloads',
    ];
    unrelatedImport.folders.production['/workloads'] = [];
    await expect(scanWith(unrelatedImport, HOST).scan).resolves.toMatchObject({
      status: 'fresh',
      referenced: false,
      imported: false,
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

  it('reads each folder\u2019s secrets and imports concurrently', async () => {
    let secretsStarted = false;
    let importsStarted = false;
    const release = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const path = url.searchParams.get('path') ?? url.searchParams.get('secretPath') ?? '';
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
      }
      if (url.pathname === '/api/v1/projects/project-1') {
        return Response.json({ project: { environments: [{ slug: 'production' }] } });
      }
      if (url.pathname === '/api/v1/folders') {
        return Response.json({ folders: path === '/' ? [{ name: 'shared' }] : [] });
      }
      if (path === '/shared' && url.pathname === '/api/v4/secrets') {
        secretsStarted = true;
        await release.promise;
        return Response.json({ secrets: [] });
      }
      if (path === '/shared' && url.pathname === '/api/v2/secret-imports') {
        importsStarted = true;
        await release.promise;
        return Response.json({ secretImports: [] });
      }
      if (url.pathname === '/api/v4/secrets') return Response.json({ secrets: [] });
      if (url.pathname === '/api/v2/secret-imports') return Response.json({ secretImports: [] });
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    const deadlineMs = Date.now() + 25_000;
    const scan = client.scanForDelete({ ...TARGET, isReference, deadlineMs });
    try {
      await vi.waitFor(() => expect(secretsStarted && importsStarted).toBe(true));
    } finally {
      release.resolve();
    }
    await expect(scan).resolves.toMatchObject({ status: 'fresh' });
  });

  it('scans environments concurrently under one shared folder concurrency cap', async () => {
    let productionStarted = false;
    let devStarted = false;
    let activeSecrets = 0;
    let maxSecrets = 0;
    const release = Promise.withResolvers<void>();
    const childNames = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const environment = url.searchParams.get('environment') ?? '';
      const path = url.searchParams.get('path') ?? url.searchParams.get('secretPath') ?? '';
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
      }
      if (url.pathname === '/api/v1/projects/project-1') {
        return Response.json({
          project: { environments: [{ slug: 'production' }, { slug: 'dev' }] },
        });
      }
      if (url.pathname === '/api/v1/folders') {
        const names = path === '/' ? childNames : [];
        return Response.json({ folders: names.map(name => ({ name })) });
      }
      if (url.pathname === '/api/v4/secrets') {
        if (path !== '/') {
          activeSecrets += 1;
          maxSecrets = Math.max(maxSecrets, activeSecrets);
          if (environment === 'production') productionStarted = true;
          if (environment === 'dev') devStarted = true;
          try {
            await release.promise;
            return Response.json({ secrets: [] });
          } finally {
            activeSecrets -= 1;
          }
        }
        return Response.json({ secrets: [] });
      }
      if (url.pathname === '/api/v2/secret-imports') return Response.json({ secretImports: [] });
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    const deadlineMs = Date.now() + 25_000;
    const scan = client.scanForDelete({ ...TARGET, isReference, deadlineMs });
    try {
      await vi.waitFor(() =>
        expect(productionStarted && devStarted && activeSecrets >= 8).toBe(true)
      );
    } finally {
      release.resolve();
    }
    await expect(scan).resolves.toMatchObject({ status: 'fresh' });
    expect(maxSecrets).toBeLessThanOrEqual(8);
    expect(maxSecrets).toBe(8);
  });

  it('logs in once per Worker-scope delete scan with an expiring token', async () => {
    let logins = 0;
    const childNames = Array.from({ length: 12 }, (_, index) => `f${index}`);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        logins += 1;
        return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
      }
      if (url.pathname === '/api/v1/projects/project-1') {
        return Response.json({ project: { environments: [{ slug: 'production' }] } });
      }
      if (url.pathname === '/api/v1/folders') {
        const path = url.searchParams.get('path') ?? '/';
        return Response.json({
          folders: path === '/' ? childNames.map(name => ({ name })) : [],
        });
      }
      if (url.pathname === '/api/v4/secrets') return Response.json({ secrets: [] });
      if (url.pathname === '/api/v2/secret-imports') return Response.json({ secretImports: [] });
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
      sharePendingLogin: false,
    });
    await expect(
      client.scanForDelete({ ...TARGET, isReference, deadlineMs: Date.now() + 25_000 })
    ).resolves.toMatchObject({ status: 'fresh' });
    expect(logins).toBe(1);
  });
});

describe('InfisicalClient CRUD metadata inventory', () => {
  afterEach(stubOfflineNetwork);

  it.each([
    ['http error', () => new Response(null, { status: 500 })],
    ['malformed body', () => new Response('not-json')],
    [
      'missing secretPath',
      () => Response.json({ secrets: [{ id: 'i', secretKey: 'K', version: 1, type: 'shared' }] }),
    ],
  ] as const)(
    'fails closed without folder fallback on recursive metadata %s',
    async (_name, answer) => {
      const calls = standInStep(call => {
        if (call.url.pathname === '/api/v4/secrets') return answer();
        return new Response('unexpected', { status: 500 });
      });
      const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
      await expect(client.listMetadataForCrud('development')).resolves.toMatchObject({
        status: 'unreachable',
      });
      expect(calls.some(call => call.url.pathname === '/api/v1/folders')).toBe(false);
    }
  );

  it('falls back to bounded folder reads when recursive metadata overflows', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const calls = standInStep(call => {
      const path =
        call.url.searchParams.get('secretPath') ?? call.url.searchParams.get('path') ?? '';
      if (call.url.pathname === '/api/v4/secrets') {
        if (call.url.searchParams.get('recursive') === 'true') {
          return new Response(new ReadableStream({ cancel }), {
            headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
          });
        }
        return Response.json({
          secrets:
            path === '/workloads'
              ? [
                  {
                    id: 's1',
                    secretKey: 'K',
                    secretPath: '/workloads',
                    version: 2,
                    type: 'shared',
                    updatedAt: '2026-12-01T00:00:00.000Z',
                  },
                ]
              : [],
        });
      }
      if (call.url.pathname === '/api/v1/folders') {
        return Response.json({ folders: path === '/' ? [{ name: 'workloads' }] : [] });
      }
      return new Response('unexpected', { status: 500 });
    });
    try {
      const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
      await expect(client.listMetadataForCrud('development')).resolves.toEqual({
        status: 'fresh',
        secrets: [
          {
            folder: '/workloads',
            key: 'K',
            version: 2,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        hidden: 0,
      });
      const secretCalls = calls.filter(call => call.url.pathname === '/api/v4/secrets');
      expect(
        secretCalls.filter(call => call.url.searchParams.get('recursive') === 'true')
      ).toHaveLength(1);
      expect(
        secretCalls
          .filter(call => call.url.searchParams.get('recursive') === 'false')
          .map(call => call.url.searchParams.get('secretPath'))
      ).toEqual(['/', '/workloads']);
      expect(calls.some(call => call.url.pathname === '/api/v1/folders')).toBe(true);
    } finally {
      cleanup.resolve();
    }
  });

  it('refreshes an operation token that expires during the metadata fallback', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let logins = 0;
    const presentedTokens: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const authorization = new Headers(init?.headers).get('authorization');
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        logins += 1;
        return Response.json({ accessToken: `token-${logins}`, expiresIn: 600 });
      }
      if (authorization !== null) {
        presentedTokens.push(authorization.replace(/^Bearer\s+/, ''));
      }
      if (url.pathname === '/api/v4/secrets') {
        if (url.searchParams.get('recursive') === 'true') {
          return new Response(new ReadableStream({ cancel }), {
            headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
          });
        }
        return Response.json({ secrets: [] });
      }
      if (url.pathname === '/api/v1/folders') {
        const path = url.searchParams.get('path') ?? '/';
        if (path === '/') {
          now += 600_000;
          return Response.json({ folders: [{ name: 'workloads' }] });
        }
        return Response.json({ folders: [] });
      }
      return new Response('unexpected', { status: 500 });
    });
    try {
      const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
        sharePendingLogin: false,
      });
      await expect(client.listMetadataForCrud('development')).resolves.toEqual({
        status: 'fresh',
        secrets: [],
        hidden: 0,
      });
      expect(logins).toBe(2);
      expect(presentedTokens).toContain('token-1');
      expect(presentedTokens).toContain('token-2');
      expect(presentedTokens.at(-1)).toBe('token-2');
    } finally {
      nowSpy.mockRestore();
      cleanup.resolve();
    }
  });

  it('refreshes an operation token invalidated during the metadata fallback', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    let logins = 0;
    let invalidated = false;
    const presentedTokens: string[] = [];
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
      sharePendingLogin: false,
    });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const authorization = new Headers(init?.headers).get('authorization');
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        logins += 1;
        return Response.json({ accessToken: `token-${logins}`, expiresIn: 600 });
      }
      if (authorization !== null) {
        presentedTokens.push(authorization.replace(/^Bearer\s+/, ''));
      }
      if (url.pathname === '/api/v4/secrets') {
        if (url.searchParams.get('recursive') === 'true') {
          return new Response(new ReadableStream({ cancel }), {
            headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
          });
        }
        return Response.json({ secrets: [] });
      }
      if (url.pathname === '/api/v1/projects/project-1') {
        return new Response('expired', { status: 401 });
      }
      if (url.pathname === '/api/v1/folders') {
        const path = url.searchParams.get('path') ?? '/';
        if (path === '/' && !invalidated) {
          invalidated = true;
          await client.listProjectEnvironmentsForCrud();
          return Response.json({ folders: [{ name: 'workloads' }] });
        }
        return Response.json({ folders: [] });
      }
      return new Response('unexpected', { status: 500 });
    });
    try {
      await expect(client.listMetadataForCrud('development')).resolves.toEqual({
        status: 'fresh',
        secrets: [],
        hidden: 0,
      });
      expect(logins).toBe(2);
      expect(presentedTokens).toContain('token-1');
      expect(presentedTokens.at(-1)).toBe('token-2');
    } finally {
      cleanup.resolve();
    }
  });

  it('logs in once per Worker-scope metadata read with an expiring token', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    let logins = 0;
    const childNames = Array.from({ length: 12 }, (_, index) => `f${index}`);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        logins += 1;
        return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        if (url.searchParams.get('recursive') === 'true') {
          return new Response(new ReadableStream({ cancel }), {
            headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
          });
        }
        return Response.json({ secrets: [] });
      }
      if (url.pathname === '/api/v1/folders') {
        const path = url.searchParams.get('path') ?? '/';
        return Response.json({
          folders: path === '/' ? childNames.map(name => ({ name })) : [],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    try {
      const client = new InfisicalClient(CONFIG, async () => 'login-jwt', {
        sharePendingLogin: false,
      });
      await expect(client.listMetadataForCrud('development')).resolves.toEqual({
        status: 'fresh',
        secrets: [],
        hidden: 0,
      });
      expect(logins).toBe(1);
    } finally {
      cleanup.resolve();
    }
  });

  it('stops the metadata folder fallback after one bounded frontier batch on failure', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const childNames = Array.from({ length: 20 }, (_, index) => `f${index}`);
    let folderListings = 0;
    standInStep(call => {
      const path =
        call.url.searchParams.get('secretPath') ?? call.url.searchParams.get('path') ?? '';
      if (call.url.pathname === '/api/v4/secrets') {
        if (call.url.searchParams.get('recursive') === 'true') {
          return new Response(new ReadableStream({ cancel }), {
            headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
          });
        }
        return Response.json({ secrets: [] });
      }
      if (call.url.pathname === '/api/v1/folders') {
        folderListings += 1;
        if (path === '/') {
          return Response.json({ folders: childNames.map(name => ({ name })) });
        }
        return new Response('down', { status: 500 });
      }
      return new Response('unexpected', { status: 500 });
    });
    try {
      const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
      await expect(client.listMetadataForCrud('development')).resolves.toEqual({
        status: 'unreachable',
        detail: 'manager folder list failed',
      });
      expect(folderListings).toBe(1 + 8);
    } finally {
      cleanup.resolve();
    }
  });
});

describe('InfisicalClient hasSecretForCrud and ensureFolderForCrud', () => {
  afterEach(stubOfflineNetwork);

  it('refuses an oversized declared manager body without waiting for cancellation', async () => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    standInStep(
      () =>
        new Response(new ReadableStream({ cancel }), {
          headers: { 'Content-Length': String(8 * 1024 * 1024 + 1) },
        })
    );
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    const settled = vi.fn();
    const read = client.hasSecretForCrud('production', '/workloads/web', 'SECRET').then(settled);
    try {
      await vi.waitFor(() =>
        expect(settled).toHaveBeenCalledWith({
          status: 'unreachable',
          detail: 'manager crud read response did not match',
        })
      );
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      cleanup.resolve();
      await read;
    }
  });

  it('checks key existence metadata-only (viewSecretValue=false) and treats SecretPathNotFound as false', async () => {
    const calls = standInStep(call => {
      const path = call.url.searchParams.get('secretPath');
      if (path === '/workloads/web') {
        return Response.json({
          secrets: [
            {
              id: 's1',
              secretKey: 'EXISTING_KEY',
              secretPath: '/workloads/web',
              type: 'shared',
              version: 2,
              secretValue: '<hidden>',
              secretValueHidden: true,
            },
          ],
        });
      }
      if (path === '/workloads/missing') {
        return Response.json({ error: 'SecretPathNotFound' }, { status: 404 });
      }
      return new Response('boom', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    await expect(
      client.hasSecretForCrud('production', '/workloads/web', 'EXISTING_KEY')
    ).resolves.toEqual({ status: 'fresh', exists: true });
    await expect(
      client.hasSecretForCrud('production', '/workloads/web', 'OTHER_KEY')
    ).resolves.toEqual({ status: 'fresh', exists: false });
    await expect(
      client.hasSecretForCrud('production', '/workloads/missing', 'ANY_KEY')
    ).resolves.toEqual({ status: 'fresh', exists: false });
    await expect(
      client.hasSecretForCrud('production', '/workloads/err', 'ANY_KEY')
    ).resolves.toMatchObject({ status: 'unreachable' });

    const secretCalls = calls.filter(c => c.url.pathname === '/api/v4/secrets');
    expect(secretCalls.length).toBeGreaterThan(0);
    for (const c of secretCalls) {
      expect(c.url.searchParams.get('viewSecretValue')).toBe('false');
    }
  });

  it('creates missing folder segments parent-first, skips existing, recovers from races, and blocks /ci/minting', async () => {
    const createdBodies: Array<{
      workspaceId: string;
      environment: string;
      name: string;
      path: string;
    }> = [];
    const tree: Record<string, string[]> = { '/': [], '/workloads': [] };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
      }
      if (url.pathname === '/api/v1/folders' && (init?.method ?? 'GET') === 'GET') {
        const path = url.searchParams.get('path') ?? '/';
        return Response.json({ folders: (tree[path] ?? []).map(name => ({ name })) });
      }
      if (url.pathname === '/api/v1/folders' && init?.method === 'POST') {
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '') as {
          workspaceId: string;
          environment: string;
          name: string;
          path: string;
        };
        createdBodies.push(body);
        tree[body.path] = [...(tree[body.path] ?? []), body.name];
        return Response.json({ folder: { id: 'f', name: body.name } });
      }
      return new Response('unexpected', { status: 500 });
    });

    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(client.ensureFolderForCrud('dev', '/workloads/web')).resolves.toEqual({
      status: 'ok',
    });
    expect(createdBodies).toEqual([
      { workspaceId: 'project-1', environment: 'dev', name: 'workloads', path: '/' },
      { workspaceId: 'project-1', environment: 'dev', name: 'web', path: '/workloads' },
    ]);

    // Second call skips both existing segments.
    createdBodies.length = 0;
    await expect(client.ensureFolderForCrud('dev', '/workloads/web')).resolves.toEqual({
      status: 'ok',
    });
    expect(createdBodies).toEqual([]);

    // Concurrent creation race: POST fails 400, re-list sees folder -> ok.
    let listCount = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: ACCESS_TOKEN, expiresIn: 600 });
      }
      if (url.pathname === '/api/v1/folders' && (init?.method ?? 'GET') === 'GET') {
        listCount += 1;
        return Response.json({ folders: listCount === 1 ? [] : [{ name: 'shared' }] });
      }
      if (url.pathname === '/api/v1/folders' && init?.method === 'POST') {
        return new Response('already exists', { status: 400 });
      }
      return new Response('unexpected', { status: 500 });
    });
    await expect(client.ensureFolderForCrud('dev', '/shared')).resolves.toEqual({ status: 'ok' });

    // List failure -> unreachable.
    standInStep(() => new Response('down', { status: 500 }));
    await expect(client.ensureFolderForCrud('dev', '/shared')).resolves.toMatchObject({
      status: 'unreachable',
    });

    // /ci/minting hard-blocked with zero fetches.
    const mintingCalls = standInStep(() => Response.json({}));
    await expect(client.ensureFolderForCrud('dev', '/ci/minting')).resolves.toMatchObject({
      status: 'unreachable',
    });
    expect(mintingCalls).toEqual([]);
  });
});

describe('InfisicalClient minting-folder containment', () => {
  afterEach(stubOfflineNetwork);

  const secret = (secretKey: string, secretPath: string, secretValue: string) => ({
    id: `${secretPath}:${secretKey}`,
    secretKey,
    secretPath,
    secretValue,
    version: 1,
    type: 'shared',
    secretValueHidden: false,
  });

  it('derives MINTING_FOLDER from the shared contract', () => {
    expect(MINTING_FOLDER).toBe(MINTING_FOLDER_PATH);
  });

  it('reads CRUD metadata in one recursive request and skips /ci/minting paths', async () => {
    const calls = standInStep(call => {
      if (call.url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            secret('MINT', '/ci/minting', 'm1'),
            secret('MINT_SUB', '/ci/minting/nested', 'm2'),
            secret('SIBLING', '/ci/minting-other', 's'),
            secret('OK', '/ci/ok', 'o'),
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(client.listMetadataForCrud('development')).resolves.toEqual({
      status: 'fresh',
      secrets: [
        { folder: '/ci/minting-other', key: 'SIBLING', version: 1, updatedAt: null },
        { folder: '/ci/ok', key: 'OK', version: 1, updatedAt: null },
      ],
      hidden: 0,
    });

    const secretCalls = calls.filter(call => call.url.pathname === '/api/v4/secrets');
    expect(secretCalls).toHaveLength(1);
    const secretCall = secretCalls[0];
    expect(secretCall?.url.searchParams.get('secretPath')).toBe('/');
    expect(secretCall?.url.searchParams.get('recursive')).toBe('true');
    expect(secretCall?.url.searchParams.get('viewSecretValue')).toBe('false');
    expect(calls.some(call => call.url.pathname === '/api/v1/folders')).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('drops minting paths from non-minting CRUD reads and keeps siblings', async () => {
    standInStep(call => {
      if (call.url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            secret('MINT', '/ci/minting', 'm1'),
            secret('MINT_SUB', '/ci/minting/nested', 'm2'),
            secret('SIBLING', '/ci/minting-other', 's'),
            secret('OK', '/ci/ok', 'o'),
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    const read = await client.readFolderForCrud('development', '/ci');
    expect(read.status).toBe('fresh');
    if (read.status !== 'fresh') throw new Error('expected a fresh read');
    expect(read.entries.map(entry => entry.name)).toEqual(['SIBLING', 'OK']);
  });

  it('drops minting paths and descendants from non-minting recursive reads', async () => {
    standInStep(call => {
      if (call.url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            secret('MINT', '/ci/minting', 'm1'),
            secret('MINT_SUB', '/ci/minting/nested', 'm2'),
            secret('SIBLING', '/ci/minting-other', 's'),
            secret('OK', '/ci/ok', 'o'),
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    const read = await client.readFolder('/ci', null);
    expect(read.status).toBe('fresh');
    if (read.status !== 'fresh') throw new Error('expected a fresh read');
    expect(read.entries.map(entry => entry.name)).toEqual(['SIBLING', 'OK']);
  });

  it('reads a minting credential non-recursively from MINTING_FOLDER', async () => {
    const calls = standInStep(call => {
      if (call.url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            secret('TOKEN', '/ci/minting', 'secret-value'),
            secret('NESTED', '/ci/minting/nested', 'nested-value'),
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(client.readMintingSecret('TOKEN')).resolves.toEqual({
      status: 'ok',
      value: 'secret-value',
    });
    const secretCall = calls.find(call => call.url.pathname === '/api/v4/secrets');
    expect(secretCall?.url.searchParams.get('secretPath')).toBe('/ci/minting');
    expect(secretCall?.url.searchParams.get('recursive')).toBe('false');
  });

  it('treats minting values with leading or embedded reference syntax as missing', async () => {
    const calls = standInStep(call => {
      if (call.url.pathname === '/api/v4/secrets') {
        return Response.json({
          secrets: [
            secret('LEADING', '/ci/minting', '${production.shared.KEY}'),
            secret('EMBEDDED', '/ci/minting', 'prefix-${production.shared.KEY}'),
            secret('LONE', '/ci/minting', 'plain $ and { value'),
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');
    await expect(client.readMintingSecret('LEADING')).resolves.toEqual({ status: 'missing' });
    await expect(client.readMintingSecret('EMBEDDED')).resolves.toEqual({ status: 'missing' });
    await expect(client.readMintingSecret('LONE')).resolves.toEqual({
      status: 'ok',
      value: 'plain $ and { value',
    });
    expect(calls.length).toBeGreaterThan(0);
  });
});

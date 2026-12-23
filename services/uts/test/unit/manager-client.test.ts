import { describe, expect, it } from 'vitest';
import type { ManagerLoginJwtResult } from '../../src/dos/UtsManagerAuthDO';
import { ManagerClient, rotationSecretName } from '../../src/manager/client';
import type { ManagerConfig } from '../../src/manager/config';

const CONFIG: ManagerConfig = {
  baseUrl: 'https://manager.test',
  projectId: 'project-1',
  environmentSlug: 'production',
  identityId: '49efdbc2-f186-4ae0-ba06-941d4b311b21',
  login: {
    issuer: 'https://uts.test/manager-auth',
    subject: 'uts:production:rotation',
    audience: 'https://eu.infisical.com/identities/49efdbc2-f186-4ae0-ba06-941d4b311b21',
  },
};

const NAME = 'uts_app_a_20261126_030512';
const VALUE = 'synthetic-password-value';

type Call = {
  method: string;
  url: URL;
  body: unknown;
  authorization: string | null;
  redirect: string | undefined;
};

/** A stand-in manager: answers login with a token and every other request with `answer`. */
function standIn(answer: (call: Call) => Response, login: () => Response = loginOk) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      url,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      authorization: new Headers(init?.headers).get('authorization'),
      redirect: init?.redirect,
    };
    calls.push(call);
    return url.pathname === '/api/v1/auth/jwt-auth/login' ? login() : answer(call);
  };
  return { calls, fetcher };
}

function loginOk(): Response {
  return Response.json({ accessToken: 'access-1', expiresIn: 600, tokenType: 'Bearer' });
}

const signed = async (): Promise<ManagerLoginJwtResult> => ({ status: 'signed', jwt: 'login-jwt' });

describe('ManagerClient', () => {
  it('logs in once with the login JWT and creates the secret in /admin/identity-store only', async () => {
    const manager = standIn(() => Response.json({ secret: { id: 'secret-1' } }));
    const client = new ManagerClient(CONFIG, signed, manager.fetcher);
    expect(await client.createIdentityStoreSecret(NAME, VALUE)).toEqual({ status: 'created' });
    expect(await client.describeIdentityStoreSecret(NAME)).toEqual({ status: 'present' });

    const [login, create, describe] = manager.calls;
    expect(manager.calls).toHaveLength(3);
    expect(login?.body).toEqual({ identityId: CONFIG.identityId, jwt: 'login-jwt' });
    expect(create?.method).toBe('POST');
    expect(create?.url.pathname).toBe(`/api/v4/secrets/${NAME}`);
    expect(create?.authorization).toBe('Bearer access-1');
    expect(create?.body).toEqual({
      projectId: 'project-1',
      environment: 'production',
      secretPath: '/admin/identity-store',
      secretValue: VALUE,
      type: 'shared',
    });
    expect(describe?.url.searchParams.get('secretPath')).toBe('/admin/identity-store');
    expect(describe?.url.searchParams.get('viewSecretValue')).toBe('false');
  });

  it('cancels the unread describe body instead of leaving its timeout pinned', async () => {
    let cancelled = 0;
    const tracked = (status: number) =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            // Never yields: describe decides by status alone.
          },
          cancel() {
            cancelled += 1;
          },
        }),
        { status }
      );
    const manager = standIn(() => tracked(200));
    const client = new ManagerClient(CONFIG, signed, manager.fetcher);
    expect(await client.describeIdentityStoreSecret(NAME)).toEqual({ status: 'present' });
    expect(cancelled).toBe(1);
    const missing = standIn(() => tracked(404));
    const missingClient = new ManagerClient(CONFIG, signed, missing.fetcher);
    expect(await missingClient.describeIdentityStoreSecret(NAME)).toEqual({ status: 'missing' });
    expect(cancelled).toBe(2);
  });

  it('reports a write that waits for approval, and a secret that does not exist yet', async () => {
    const manager = standIn(call =>
      call.method === 'POST'
        ? Response.json({ approval: { id: 'approval-1', status: 'open' } })
        : Response.json({ message: 'Secret not found' }, { status: 404 })
    );
    const client = new ManagerClient(CONFIG, signed, manager.fetcher);
    expect(await client.createIdentityStoreSecret(NAME, VALUE)).toEqual({
      status: 'approval_pending',
    });
    expect(await client.describeIdentityStoreSecret(NAME)).toEqual({ status: 'missing' });
  });

  it('reports 429 and 5xx as unreachable, with the Retry-After of a 429', async () => {
    const busy = standIn(
      () => new Response(null, { status: 429, headers: { 'retry-after': '7' } })
    );
    expect(
      await new ManagerClient(CONFIG, signed, busy.fetcher).createIdentityStoreSecret(NAME, VALUE)
    ).toEqual({
      status: 'unreachable',
      detail: 'manager create failed with status 429',
      retryAfterMs: 7000,
    });
    const createDown = standIn(() => new Response(null, { status: 502 }));
    expect(
      await new ManagerClient(CONFIG, signed, createDown.fetcher).createIdentityStoreSecret(
        NAME,
        VALUE
      )
    ).toEqual({
      status: 'unreachable',
      detail: 'manager create failed with status 502',
      retryAfterMs: null,
      mayHaveMutated: true,
    });
    const down = standIn(loginOk, () => new Response(null, { status: 502 }));
    expect(
      await new ManagerClient(CONFIG, signed, down.fetcher).describeIdentityStoreSecret(NAME)
    ).toEqual({
      status: 'unreachable',
      detail: 'manager login failed with status 502',
      retryAfterMs: null,
    });
    const offline = new ManagerClient(CONFIG, signed, async () => {
      throw new TypeError('network down');
    });
    expect(await offline.describeIdentityStoreSecret(NAME)).toEqual({
      status: 'unreachable',
      detail: 'manager login request failed',
      retryAfterMs: null,
    });
    const noSigner = new ManagerClient(CONFIG, async () => {
      throw new Error('object unavailable');
    });
    expect(await noSigner.describeIdentityStoreSecret(NAME)).toEqual({
      status: 'unreachable',
      detail: 'login JWT could not be signed',
      retryAfterMs: null,
    });
  });

  it('names the login or create request that failed or timed out', async () => {
    const offline = new ManagerClient(
      CONFIG,
      signed,
      standIn(() => {
        throw new TypeError('network down');
      }).fetcher
    );
    expect(await offline.createIdentityStoreSecret(NAME, VALUE)).toEqual({
      status: 'unreachable',
      detail: 'manager create request failed',
      retryAfterMs: null,
      mayHaveMutated: true,
    });

    const timeout = () => {
      const error = new Error('slow');
      error.name = 'TimeoutError';
      throw error;
    };
    const timedOutCreate = new ManagerClient(CONFIG, signed, standIn(timeout).fetcher);
    expect(await timedOutCreate.createIdentityStoreSecret(NAME, VALUE)).toEqual({
      status: 'unreachable',
      detail: 'manager create request timed out',
      retryAfterMs: null,
      mayHaveMutated: true,
    });

    const timedOutLogin = new ManagerClient(CONFIG, signed, standIn(timeout, timeout).fetcher);
    expect(await timedOutLogin.createIdentityStoreSecret(NAME, VALUE)).toEqual({
      status: 'unreachable',
      detail: 'manager login request timed out',
      retryAfterMs: null,
    });
  });

  it('reports a refused login or permission as refused, and logs in again after a 403', async () => {
    const refusedLogin = standIn(loginOk, () =>
      Response.json({ message: 'invalid jwt' }, { status: 401 })
    );
    expect(
      await new ManagerClient(CONFIG, signed, refusedLogin.fetcher).createIdentityStoreSecret(
        NAME,
        VALUE
      )
    ).toEqual({ status: 'refused', detail: 'manager login failed with status 401' });

    const forbidden = standIn(() => Response.json({ message: 'forbidden' }, { status: 403 }));
    const client = new ManagerClient(CONFIG, signed, forbidden.fetcher);
    const result = await client.createIdentityStoreSecret(NAME, VALUE);
    expect(result).toEqual({ status: 'refused', detail: 'manager create failed with status 403' });
    expect(JSON.stringify(result)).not.toContain(VALUE);
    await client.describeIdentityStoreSecret(NAME);
    expect(forbidden.calls.filter(call => call.url.pathname.endsWith('/login'))).toHaveLength(2);

    const misconfigured = new ManagerClient(
      CONFIG,
      async () => ({ status: 'misconfigured', reason: 'wrong name' }),
      forbidden.fetcher
    );
    expect(await misconfigured.describeIdentityStoreSecret(NAME)).toEqual({
      status: 'refused',
      detail: 'login key object refused its name',
    });
  });

  it('refuses a redirect instead of re-sending the access token to its target', async () => {
    const moved = standIn(
      () =>
        new Response(null, {
          status: 307,
          headers: { location: 'https://elsewhere.test/secrets' },
        })
    );
    expect(
      await new ManagerClient(CONFIG, signed, moved.fetcher).createIdentityStoreSecret(NAME, VALUE)
    ).toEqual({ status: 'refused', detail: 'manager create failed with status 307' });

    const movedLogin = standIn(
      () => Response.json({ secret: { id: 'secret-1' } }),
      () => new Response(null, { status: 302 })
    );
    expect(
      await new ManagerClient(CONFIG, signed, movedLogin.fetcher).describeIdentityStoreSecret(NAME)
    ).toEqual({ status: 'refused', detail: 'manager login failed with status 302' });

    expect(moved.calls).toHaveLength(2);
    expect(moved.calls.every(call => call.redirect === 'manual')).toBe(true);
    expect(moved.calls[1]?.authorization).toBe('Bearer access-1');
    expect(moved.calls.every(call => call.url.origin === 'https://manager.test')).toBe(true);
    expect(movedLogin.calls.every(call => call.redirect === 'manual')).toBe(true);
  });

  it('refuses an oversized login answer instead of buffering it whole', async () => {
    const huge = standIn(
      () => Response.json({ secret: { id: 'secret-1' } }),
      () =>
        Response.json({
          accessToken: 'x'.repeat(65 * 1024),
          expiresIn: 600,
          tokenType: 'Bearer',
        })
    );
    expect(
      await new ManagerClient(CONFIG, signed, huge.fetcher).createIdentityStoreSecret(NAME, VALUE)
    ).toEqual({ status: 'refused', detail: 'manager login response did not match' });
  });

  it('refuses a malformed create answer', async () => {
    const odd = standIn(() => Response.json({ unexpected: true }));
    expect(
      await new ManagerClient(CONFIG, signed, odd.fetcher).createIdentityStoreSecret(NAME, VALUE)
    ).toEqual({
      status: 'refused',
      detail: 'manager create response did not match',
      mayHaveMutated: true,
    });
  });

  it('treats truncated, empty, errored, and timed-out 2xx create answers as unreachable', async () => {
    const failingBody = (name: string): Response => {
      const error = new Error('body failed');
      error.name = name;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(error);
          },
        }),
        { status: 200 }
      );
    };
    const cases: Array<{ label: string; response: () => Response; detail: string }> = [
      {
        label: 'truncated JSON',
        response: () => new Response('{"secret":{"id":', { status: 200 }),
        detail: 'manager create response truncated',
      },
      {
        label: 'empty body',
        response: () => new Response('', { status: 200 }),
        detail: 'manager create response truncated',
      },
      {
        label: 'stream error',
        response: () => failingBody('Error'),
        detail: 'manager create request failed',
      },
      {
        label: 'mid-body timeout',
        response: () => failingBody('TimeoutError'),
        detail: 'manager create request timed out',
      },
    ];
    for (const fault of cases) {
      const manager = standIn(fault.response);
      expect(
        await new ManagerClient(CONFIG, signed, manager.fetcher).createIdentityStoreSecret(
          NAME,
          VALUE
        ),
        fault.label
      ).toEqual({
        status: 'unreachable',
        detail: fault.detail,
        retryAfterMs: null,
        mayHaveMutated: true,
      });
    }
  });

  it('treats truncated, errored, and timed-out 2xx login answers as unreachable', async () => {
    const failingBody = (name: string): Response => {
      const error = new Error('body failed');
      error.name = name;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(error);
          },
        }),
        { status: 200 }
      );
    };
    const cases: Array<{ label: string; login: () => Response; detail: string }> = [
      {
        label: 'truncated JSON',
        login: () => new Response('{"accessToken":"access-1"', { status: 200 }),
        detail: 'manager login response truncated',
      },
      {
        label: 'stream error',
        login: () => failingBody('Error'),
        detail: 'manager login request failed',
      },
      {
        label: 'mid-body timeout',
        login: () => failingBody('TimeoutError'),
        detail: 'manager login request timed out',
      },
    ];
    for (const fault of cases) {
      const manager = standIn(() => Response.json({ secret: { id: 'secret-1' } }), fault.login);
      expect(
        await new ManagerClient(CONFIG, signed, manager.fetcher).createIdentityStoreSecret(
          NAME,
          VALUE
        ),
        fault.label
      ).toEqual({ status: 'unreachable', detail: fault.detail, retryAfterMs: null });
    }

    const mismatch = standIn(
      () => Response.json({ secret: { id: 'secret-1' } }),
      () => Response.json({ accessToken: 'access-1' })
    );
    expect(
      await new ManagerClient(CONFIG, signed, mismatch.fetcher).createIdentityStoreSecret(
        NAME,
        VALUE
      )
    ).toEqual({ status: 'refused', detail: 'manager login response did not match' });
  });
});

describe('rotationSecretName', () => {
  it('names the login and the UTC request time', () => {
    expect(rotationSecretName('uts_pat_b', new Date('2026-11-26T23:30:05Z'))).toBe(
      'uts_pat_b_20261126_233005'
    );
    expect(() => rotationSecretName('Bad-Login', new Date('2026-11-26T00:00:00Z'))).toThrow();
  });
});

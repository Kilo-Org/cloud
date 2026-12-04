import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagerConfig } from '../../src/env';
import { InfisicalClient } from '../../src/infisical/client';
import { stubOfflineNetwork } from './manager';

const ACCESS_TOKEN = 'manager-access-token';

const CONFIG: ManagerConfig = {
  baseUrl: 'https://manager.sts-test.invalid',
  projectId: 'project-1',
  projectSlug: 'kilo-lease',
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

  it('refuses a lease-create redirect, so no lease is reported created', async () => {
    const calls = standInStep(() => redirectTo('https://elsewhere.test/api/v1/leases'));
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    expect(await client.createLease({ name: 'replica-read', path: '/admin/replica' }, 900)).toEqual(
      {
        status: 'unreachable',
        detail: 'manager lease create failed with status 307',
        retryAfterMs: null,
      }
    );
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.redirect === 'manual')).toBe(true);
    expect(calls.every(call => call.url.origin === 'https://manager.sts-test.invalid')).toBe(true);
  });

  it('refuses a lease-revoke redirect without reading its body', async () => {
    const redirect = redirectTo('https://elsewhere.test/api/v1/dynamic-secrets/leases/lease-1');
    const bodyRead = vi.fn(() => Promise.reject(new Error('redirect body was read')));
    Object.defineProperty(redirect, 'json', { value: bodyRead });
    const calls = standInStep(() => redirect);
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    expect(
      await client.revokeLease({ name: 'replica-read', path: '/admin/replica' }, 'lease-1')
    ).toEqual({
      status: 'unreachable',
      detail: 'manager lease revoke failed with status 307',
      retryAfterMs: null,
    });
    expect(bodyRead).not.toHaveBeenCalled();
    const [, revoke] = calls;
    expect(revoke?.method).toBe('DELETE');
    expect(calls.every(call => call.redirect === 'manual')).toBe(true);
    expect(calls.every(call => call.url.origin === 'https://manager.sts-test.invalid')).toBe(true);
  });

  it('keeps the typed failure and Retry-After when cancelling the error body rejects', async () => {
    const unreadable = new Response(
      new ReadableStream({
        cancel() {
          throw new Error('cancel failed');
        },
      }),
      { status: 429, headers: { 'retry-after': '3' } }
    );
    const calls = standInStep(() => unreadable);
    const client = new InfisicalClient(CONFIG, async () => 'login-jwt');

    expect(
      await client.revokeLease({ name: 'replica-read', path: '/admin/replica' }, 'lease-1')
    ).toEqual({
      status: 'unreachable',
      detail: 'manager lease revoke failed with status 429',
      retryAfterMs: 3000,
    });
    expect(calls.every(call => call.redirect === 'manual')).toBe(true);
    expect(calls.every(call => call.url.origin === 'https://manager.sts-test.invalid')).toBe(true);
  });
});

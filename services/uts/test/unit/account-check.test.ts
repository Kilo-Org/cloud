import {
  AccountCheckAnswerSchema,
  AccountCheckRequestSchema,
  UTS_ACCOUNT_CHECK_PATH,
  UTS_ACCOUNT_EMAIL_EXISTS_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AccountCanary } from '../../src/account/canary';
import { type AccountCheckDeps, handleAccountCheckRequest } from '../../src/account/check';
import { IdentityStoreError } from '../../src/db/client';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

/**
 * `POST /internal/accounts/check` over a stub STS check and a stub reader: the admission order,
 * the one-boolean answer, no caching, and the fail-closed answers while the replica is unbound or
 * does not answer. test/db runs the reader statement itself on the reader login.
 */

const ISSUER = 'http://localhost:8800';
const ACCOUNT = 'app-user-1';

/** The bearer a test sends: `<workload> <scope>`; the stub check reads it back. */
const tokens: ServiceTokenVerifier = async (authorization, scope) => {
  if (authorization === null) return { status: 'missing' };
  const [workload, granted] = authorization.replace(/^Bearer /, '').split(' ');
  if (granted === undefined) return { status: 'invalid' };
  if (granted !== scope) return { status: 'insufficient_scope' };
  return { status: 'verified', workload };
};

function deps(
  check: AccountCheckDeps['check'],
  serviceTokens: ServiceTokenVerifier = tokens,
  canary: AccountCanary = { environment: 'development', appUserId: null }
): AccountCheckDeps {
  return { serviceTokens, canary, check };
}

const VERIFIED = 'web uts:accounts.read';

function post(body: unknown, bearer: string | null = VERIFIED, method = 'POST'): Request {
  return new Request(`${ISSUER}${UTS_ACCOUNT_CHECK_PATH}`, {
    method,
    headers: bearer === null ? {} : { Authorization: `Bearer ${bearer}` },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}

async function call(request: Request, routeDeps: AccountCheckDeps): Promise<Response> {
  const response = await handleAccountCheckRequest(
    request,
    new URL(request.url).pathname,
    routeDeps
  );
  if (response === null) throw new Error('not the account check route');
  return response;
}

function storeError(failure: 'retryable' | 'permanent') {
  return new IdentityStoreError(failure, {
    sqlState: failure === 'retryable' ? '08006' : '42501',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

it('requires a scoped Web caller and returns only the primary email existence boolean', async () => {
  const emailExists = vi.fn(async () => true);
  const options = { ...deps(null), emailExists };
  const request = (bearer: string) =>
    new Request(`${ISSUER}${UTS_ACCOUNT_EMAIL_EXISTS_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ email: 'account@example.test' }),
    });
  expect((await call(request('other uts:accounts.read'), options)).status).toBe(403);
  expect(emailExists).not.toHaveBeenCalled();
  const response = await call(request(VERIFIED), options);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ exists: true });
  expect(emailExists).toHaveBeenCalledExactlyOnceWith('account@example.test');
  expect((await call(request(VERIFIED), deps(null))).status).toBe(503);
});

describe('POST /internal/accounts/check', () => {
  it('leaves another path alone and takes POST only', async () => {
    expect(
      await handleAccountCheckRequest(
        new Request(`${ISSUER}/internal/accounts/import`),
        '/internal/accounts/import',
        deps(async () => true)
      )
    ).toBeNull();
    const response = await call(
      post({ app_user_id: ACCOUNT }, VERIFIED, 'GET'),
      deps(async () => true)
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });

  it('asks for exactly the read scope and refuses a missing or invalid token, another scope and another workload', async () => {
    let asked: string | null = null;
    const watching: ServiceTokenVerifier = async (authorization, scope) => {
      asked = scope;
      return tokens(authorization, scope);
    };
    expect(
      (
        await call(
          post({ app_user_id: ACCOUNT }, null),
          deps(async () => true, watching)
        )
      ).status
    ).toBe(401);
    expect(
      (
        await call(
          post({ app_user_id: ACCOUNT }, 'web'),
          deps(async () => true, watching)
        )
      ).status
    ).toBe(401);
    const otherScope = await call(
      post({ app_user_id: ACCOUNT }, 'web uts:accounts.import'),
      deps(async () => true, watching)
    );
    expect(otherScope.status).toBe(403);
    expect(otherScope.headers.get('WWW-Authenticate')).toContain(
      `scope="${UTS_ACCOUNT_CHECK_SCOPE}"`
    );
    const otherWorkload = await call(
      post({ app_user_id: ACCOUNT }, 'o11y uts:accounts.read'),
      deps(async () => true, watching)
    );
    expect(otherWorkload.status).toBe(403);
    expect(await otherWorkload.json()).toEqual({ error: 'insufficient_scope' });
    expect(asked).toBe(UTS_ACCOUNT_CHECK_SCOPE);
  });

  it('answers 503 with the STS wait while the check cannot run, before reading', async () => {
    let reads = 0;
    const unavailable: ServiceTokenVerifier = async () => ({
      status: 'unavailable',
      retryAfterSeconds: 45,
    });
    const response = await call(
      post({ app_user_id: ACCOUNT }),
      deps(async () => {
        reads += 1;
        return true;
      }, unavailable)
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('45');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(reads).toBe(0);
  });

  it('fails closed with 503 while the replica is unbound, before reading the body', async () => {
    const response = await call(post({ app_user_id: ACCOUNT }), deps(null));
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('60');
  });

  it('refuses a body that is not one app user id, without reading', async () => {
    let reads = 0;
    const routeDeps = deps(async () => {
      reads += 1;
      return true;
    });
    for (const body of [
      {},
      { app_user_id: '' },
      { app_user_id: 'x'.repeat(256) },
      { app_user_id: ACCOUNT, extra: true },
      { app_user_id: 7 },
    ]) {
      const response = await call(post(body), routeDeps);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(reads).toBe(0);
  });

  it('admits only the configured production canary account, before reading, and fails closed without one', async () => {
    const canary: AccountCanary = { environment: 'production', appUserId: 'oauth/canary' };
    let reads = 0;
    const reading = async () => {
      reads += 1;
      return true;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const outsider = await call(post({ app_user_id: ACCOUNT }), deps(reading, tokens, canary));
      expect(outsider.status).toBe(403);
      expect(await outsider.json()).toEqual({ error: 'account_not_allowed' });

      const absent = await call(
        post({ app_user_id: ACCOUNT }),
        deps(reading, tokens, { environment: 'production', appUserId: null })
      );
      expect(absent.status).toBe(403);
      expect(reads).toBe(0);

      // The body checks run first: a malformed body is 400, not the canary's 403.
      expect((await call(post({}), deps(reading, tokens, canary))).status).toBe(400);
      expect(reads).toBe(0);

      const admitted = await call(
        post({ app_user_id: 'oauth/canary' }),
        deps(reading, tokens, canary)
      );
      expect(admitted.status).toBe(200);
      expect(await admitted.json()).toEqual({ exists: true });
      expect(reads).toBe(1);

      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: 'uts.account_canary.refused', scope: UTS_ACCOUNT_CHECK_SCOPE },
        { event: 'uts.account_canary.refused', scope: UTS_ACCOUNT_CHECK_SCOPE },
      ]);
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain(ACCOUNT);
    } finally {
      warn.mockRestore();
    }
  });

  it('answers one boolean for exactly the given id, with no id and no caching', async () => {
    const seen: string[] = [];
    const response = await call(
      post({ app_user_id: ACCOUNT }),
      deps(async appUserId => {
        seen.push(appUserId);
        return true;
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = await response.json();
    expect(body).toEqual({ exists: true });
    expect(AccountCheckAnswerSchema.parse(body)).toEqual({ exists: true });
    expect(AccountCheckRequestSchema.parse({ app_user_id: ACCOUNT })).toEqual({
      app_user_id: ACCOUNT,
    });
    expect(JSON.stringify(body)).not.toContain(ACCOUNT);
    expect(seen).toEqual([ACCOUNT]);

    const absent = await call(
      post({ app_user_id: ACCOUNT }),
      deps(async () => false)
    );
    expect(await absent.json()).toEqual({ exists: false });
  });

  it('fails closed on a replica failure: 503 for a retryable one, 500 for a permanent one, never false', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const [failure, status] of [
        ['retryable', 503],
        ['permanent', 500],
      ] as const) {
        const response = await call(
          post({ app_user_id: ACCOUNT }),
          deps(async () => {
            throw storeError(failure);
          })
        );
        expect(response.status).toBe(status);
        expect(await response.json()).not.toEqual({ exists: false });
      }
      expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: 'uts.account_check.failed', failure: 'retryable', sqlState: '08006' },
        { event: 'uts.account_check.failed', failure: 'permanent', sqlState: '42501' },
      ]);
      expect(error.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain(ACCOUNT);
    } finally {
      error.mockRestore();
    }
  });
});

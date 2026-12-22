import { createExecutionContext } from 'cloudflare:test';
import {
  UTS_SIGNUP_JA4_MAX_BODY_BYTES,
  UTS_SIGNUP_JA4_PATH,
  UTS_SIGNUP_JA4_SCOPE,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { handleRequest } from '../../src/http';
import { provedSignupJa4 } from '../../src/signin/flows';
import { handleSignupJa4Registration } from '../../src/signin/signup/ja4-route';
import {
  SignupJa4SaturatedError,
  bindSignupJa4Cookie,
  signupJa4CookieName,
  signupJa4HashOfReturn,
} from '../../src/signin/signup/ja4';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';
import { sha256 } from '../../src/token/credentials';
import { config, env, noSignInMethods } from '../runtime/test-env';

const path = `${config.endpoints.issuer}${UTS_SIGNUP_JA4_PATH}`;
const body = { state: 'A'.repeat(43), code_challenge: 'B'.repeat(43), ja4: 'fake_ja4' };
const binder = 'C'.repeat(43);
const auth: ServiceTokenVerifier = async () => ({ status: 'verified', workload: 'web' });

function registration(content: string) {
  return new Request(path, {
    method: 'POST',
    headers: { Authorization: 'Bearer test' },
    body: content,
  });
}

function returnPath(overrides: Record<string, string> = {}) {
  return `/authorize?${new URLSearchParams({
    client_id: 'kilo-web',
    redirect_uri: 'http://localhost:3000/api/auth/uts/callback',
    code_challenge_method: 'S256',
    state: body.state,
    code_challenge: body.code_challenge,
    ...overrides,
  }).toString()}`;
}

async function hashOf(returnTo: string) {
  const hash = signupJa4HashOfReturn(config, returnTo);
  if (hash === null) throw new Error('test return path does not identify a Web transaction');
  return await hash;
}

describe('Web JA4 registration', () => {
  it('authenticates before reading the body and keeps unauthorized errors machine-readable', async () => {
    const request = registration(JSON.stringify(body));
    const register = vi.fn(async () => {});
    const verify = vi.fn<ServiceTokenVerifier>(async () => ({
      status: 'verified',
      workload: 'not-web',
    }));
    const refused = await handleSignupJa4Registration(request, config, verify, register);
    expect(refused.status).toBe(403);
    expect(refused.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="insufficient_scope"'
    );
    await expect(refused.json()).resolves.toEqual({ error: 'insufficient_scope' });
    expect(verify).toHaveBeenCalledExactlyOnceWith('Bearer test', UTS_SIGNUP_JA4_SCOPE);
    expect(request.bodyUsed).toBe(false);
    expect(register).not.toHaveBeenCalled();

    const missing = new Request(path, {
      method: 'POST',
      headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' },
      body: JSON.stringify(body),
    });
    const response = await handleRequest(missing, env, createExecutionContext());
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="uts"');

    expect(await response.json()).toEqual({ error: 'invalid_token' });
    expect(missing.bodyUsed).toBe(false);

    const invalidRequest = registration(JSON.stringify(body));
    const invalid = await handleSignupJa4Registration(
      invalidRequest,
      config,
      async () => ({ status: 'invalid' }),
      register
    );
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="invalid_token"'
    );
    expect(await invalid.json()).toEqual({ error: 'invalid_token' });
    expect(invalidRequest.bodyUsed).toBe(false);
    expect(register).not.toHaveBeenCalled();
  });

  it.each([
    ['{', 400],
    [JSON.stringify({ ...body, callback: 'https://other.invalid' }), 400],
    [JSON.stringify({ ...body, code_challenge: 'short' }), 400],
    [JSON.stringify({ ...body, ja4: 'UPPER' }), 400],
    [JSON.stringify(body).padEnd(UTS_SIGNUP_JA4_MAX_BODY_BYTES + 1), 413],
  ])('refuses invalid registration data before the store (%s)', async (text, status) => {
    const register = vi.fn(async () => {});
    const response = await handleSignupJa4Registration(registration(text), config, auth, register);
    expect(response.status).toBe(status);
    expect(register).not.toHaveBeenCalled();
  });

  it('accepts 512 bytes and sends only the hash and digest to the store', async () => {
    const register = vi.fn(async () => {});
    const text = JSON.stringify(body).padEnd(UTS_SIGNUP_JA4_MAX_BODY_BYTES);
    const response = await handleSignupJa4Registration(registration(text), config, auth, register);
    expect(response.status).toBe(204);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).toBe('');
    expect(register).toHaveBeenCalledExactlyOnceWith(await hashOf(returnPath()), body.ja4);
  });

  it('answers 503 without echoing data when the isolate registration cap is saturated', async () => {
    const register = vi.fn(async () => {
      throw new SignupJa4SaturatedError();
    });
    const response = await handleSignupJa4Registration(
      registration(JSON.stringify(body)),
      config,
      auth,
      register
    );
    expect(response.status).toBe(503);
  });
});

describe('JA4 after identity proof', () => {
  it('ignores a different transaction cookie, duplicate binders, and non-Web return targets', async () => {
    const stored = returnPath();
    const cookie = `${signupJa4CookieName(await hashOf(stored))}=${binder}`;
    const read = vi.fn(async () => body.ja4);
    const methods = { ...noSignInMethods, signupJa4: { bind: async () => false, read } };
    const requestOf = (value: string) => new Request(path, { headers: { Cookie: value } });
    for (const other of [
      returnPath({ state: binder }),
      returnPath({ code_challenge: binder }),
      returnPath({ code_challenge_method: 'plain' }),
      returnPath({ client_id: 'kilo-mobile' }),
      returnPath({ redirect_uri: 'http://localhost:3001/api/auth/uts/callback' }),
      `${stored}&state=${binder}`,
      `https://other.invalid${stored}`,
    ]) {
      expect(await provedSignupJa4(requestOf(cookie), methods, other)).toBeUndefined();
    }
    expect(
      await provedSignupJa4(requestOf(`${cookie}; ${cookie}`), methods, stored)
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(await provedSignupJa4(requestOf(cookie), methods, stored)).toBe(body.ja4);
    expect(read).toHaveBeenCalledExactlyOnceWith(await hashOf(stored), await sha256(binder));
  });

  it('returns no signal when a lookup stays held past its deadline', async () => {
    const stored = returnPath();
    const cookie = `${signupJa4CookieName(await hashOf(stored))}=${binder}`;
    const held = Promise.withResolvers<string>();
    const read = vi.fn(() => held.promise);
    const methods = { ...noSignInMethods, signupJa4: { bind: async () => false, read } };
    try {
      const request = new Request(path, { headers: { Cookie: cookie } });
      expect(await provedSignupJa4(request, methods, stored)).toBeUndefined();
      expect(read).toHaveBeenCalledOnce();
    } finally {
      held.resolve(body.ja4);
    }
  });

  it('skips rebinding when the request already carries the transaction cookie', async () => {
    const stored = returnPath();
    const cookieName = signupJa4CookieName(await hashOf(stored));
    const bind = vi.fn(async () => true);
    const cookie = await bindSignupJa4Cookie(
      { bind, read: async () => undefined },
      config,
      stored,
      name => (name === cookieName ? binder : null)
    );
    expect(cookie).toBeUndefined();
    expect(bind).not.toHaveBeenCalled();
  });

  it('emits no unconfirmed cookie when a concurrent or slow bind misses, fails, or times out', async () => {
    const stored = returnPath();
    const cookieName = signupJa4CookieName(await hashOf(stored));
    const winnerCookie = await bindSignupJa4Cookie(
      { bind: async () => true, read: async () => undefined },
      config,
      stored
    );
    expect(winnerCookie?.startsWith(`${cookieName}=`)).toBe(true);
    expect(
      await bindSignupJa4Cookie(
        { bind: async () => false, read: async () => undefined },
        config,
        stored
      )
    ).toBeUndefined();
    expect(
      await bindSignupJa4Cookie(
        {
          bind: async () => {
            throw new Error('store unavailable');
          },
          read: async () => undefined,
        },
        config,
        stored
      )
    ).toBeUndefined();

    const held = Promise.withResolvers<boolean>();
    const bind = vi.fn(() => held.promise);
    try {
      const timedOut = await bindSignupJa4Cookie(
        { bind, read: async () => undefined },
        config,
        stored
      );
      expect(timedOut).toBeUndefined();
      expect(bind).toHaveBeenCalledOnce();
    } finally {
      held.resolve(false);
    }
  });
});

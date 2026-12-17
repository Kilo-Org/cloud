/* eslint-disable max-lines, vitest/max-expects, vitest/no-conditional-in-test -- one suite covers the extension session's commit, refresh and per-scope token supply */
import { UTS_REFRESH_TOKEN_PREFIX, encodeBase64Url } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { TestContext } from 'vitest';
import {
  UTS_CHECK_IN_SCOPES,
  checkUtsSession,
  signInUts,
  signOutUts,
  utsAccessToken,
} from './uts-session';
import type { UtsSessionStatus } from './uts-session';
import { generateDeviceKey } from './uts-auth-wire';
import type { readSession, writeSession } from './uts-session-store';
import { UTS_TARGETS } from './uts-target';

const store = vi.hoisted(() => ({
  readSession: vi.fn<typeof readSession>(),
  writeSession: vi.fn<typeof writeSession>(),
}));
vi.mock(import('./uts-session-store'), async original => ({ ...(await original()), ...store }));

const { dev, production } = UTS_TARGETS;
const { issuer } = dev;
const redirect = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
const scope = 'kilo-api:profile.read';
const subject = 'synthetic-browser-account';
const canonical = `${UTS_REFRESH_TOKEN_PREFIX}${'A'.repeat(65)}`;

const identity = {
  getRedirectURL: () => redirect,
  launchWebAuthFlow: ({ url }: { url: string }): Promise<string> => {
    const callback = new URL(redirect);
    callback.searchParams.set('code', 'A'.repeat(43));
    callback.searchParams.set('iss', issuer);
    callback.searchParams.set('state', String(new URL(url).searchParams.get('state')));
    return Promise.resolve(callback.href);
  },
};

function accessToken(
  environment = 'development',
  sid: string = crypto.randomUUID(),
  tokenScope: string = scope
): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: tokenScope.slice(0, tokenScope.indexOf(':')),
    client_id: 'kilo-extension',
    env: environment,
    exp: now + 600,
    iat: now,
    iss: issuer,
    jti: crypto.randomUUID(),
    scope: tokenScope,
    sid,
    sub: subject,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  return `header.${payload}.signature`;
}

function tokenResponse(
  refreshToken: string | undefined,
  sid: string = crypto.randomUUID()
): Response {
  const issued = UTS_CHECK_IN_SCOPES.map(tokenScope => ({
    access_token: accessToken('development', sid, tokenScope),
    audience: tokenScope.slice(0, tokenScope.indexOf(':')),
    expires_in: 600,
    scope: tokenScope,
    token_type: 'Bearer' as const,
  }));
  const [first] = issued;
  if (first === undefined) {
    throw new Error('the extension requests at least one scope');
  }
  return Response.json({
    access_token: first.access_token,
    expires_in: 600,
    issued_tokens: issued,
    scope: first.scope,
    token_type: 'Bearer',
    ...(refreshToken === undefined
      ? {}
      : { refresh_token: refreshToken, refresh_token_expires_in: 3600 }),
  });
}

function installNetwork(revokeStatus = 200) {
  const arrived = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const revocations: string[] = [];
  const urls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    urls.push(request.url);
    switch (new URL(request.url).pathname) {
      case '/token': {
        arrived.resolve();
        return response.promise;
      }
      case '/api/profile': {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      case '/revoke': {
        const value = new URLSearchParams(await request.text()).get('token');
        revocations.push(String(value));
        return new Response(null, { status: revokeStatus });
      }
      default: {
        throw new Error('Unexpected request');
      }
    }
  };
  vi.stubGlobal('fetch', fetcher);
  return { arrived: arrived.promise, respond: response.resolve, revocations, urls };
}

function scopedTokenResponse(tokenScope: string, grantId: string): Response {
  const token = accessToken('development', grantId, tokenScope);
  return Response.json({
    access_token: token,
    expires_in: 600,
    issued_tokens: [
      {
        access_token: token,
        audience: tokenScope.slice(0, tokenScope.indexOf(':')),
        expires_in: 600,
        scope: tokenScope,
        token_type: 'Bearer',
      },
    ],
    scope: tokenScope,
    token_type: 'Bearer',
  });
}

function refreshFetcher(urls: string[], grantId: string): typeof fetch {
  return input => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (new URL(url).pathname === '/token') {
      return Promise.resolve(tokenResponse(undefined, grantId));
    }
    return Promise.resolve(
      Response.json({ user: { email: 'synthetic@example.test', id: subject } })
    );
  };
}

function expectSignedIn(status: UtsSessionStatus, email: string): void {
  expect(status).toMatchObject({ email, kind: 'signedIn' });
  if (status.kind !== 'signedIn') {
    throw new Error('Expected a signed-in status');
  }
  expect(status.recheckAt).toBeGreaterThan(Date.now());
}

const lockCalls: { exclusive: boolean; name: string }[] = [];
const heldLocks = new Set<string>();
const waitingLocks = new Map<string, (() => void)[]>();

function releaseLock(name: string): void {
  const next = waitingLocks.get(name)?.shift();
  if (next === undefined) {
    heldLocks.delete(name);
  } else {
    next();
  }
}

function acquireLock(name: string, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted === true) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  if (!heldLocks.has(name)) {
    heldLocks.add(name);
    return Promise.resolve(() => {
      releaseLock(name);
    });
  }
  const { promise, resolve, reject } = Promise.withResolvers<() => void>();
  const waiters = waitingLocks.get(name) ?? [];
  const grant = () => {
    signal?.removeEventListener('abort', abort);
    resolve(() => {
      releaseLock(name);
    });
  };
  const abort = () => {
    const index = waiters.indexOf(grant);
    if (index !== -1) {
      waiters.splice(index, 1);
    }
    reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
  };
  waiters.push(grant);
  waitingLocks.set(name, waiters);
  signal?.addEventListener('abort', abort, { once: true });
  return promise;
}

async function lockRequest(
  name: string,
  input: { mode?: string; signal?: AbortSignal } | (() => Promise<unknown>),
  work?: () => Promise<unknown>
): Promise<unknown> {
  const run = typeof input === 'function' ? input : work;
  const options = typeof input === 'function' ? undefined : input;
  if (run === undefined) {
    throw new Error('Expected a lock function');
  }
  const exclusive = options?.mode !== 'shared';
  lockCalls.push({ exclusive, name });
  if (!exclusive) {
    options?.signal?.throwIfAborted();
    return run();
  }
  const release = await acquireLock(name, options?.signal);
  try {
    return await run();
  } finally {
    release();
  }
}

const sessions = new Map<string, Awaited<ReturnType<typeof readSession>>>();
const attributesSchema = z.object({ aud: z.string(), scope: z.string() }).loose();

function setup(context: TestContext): void {
  vi.resetAllMocks();
  sessions.clear();
  store.readSession.mockImplementation(environment => Promise.resolve(sessions.get(environment)));
  store.writeSession.mockImplementation((environment, record) => {
    if (record === undefined) {
      sessions.delete(environment);
    } else {
      sessions.set(environment, record);
    }
    return Promise.resolve();
  });
  lockCalls.length = 0;
  heldLocks.clear();
  waitingLocks.clear();
  vi.stubGlobal('navigator', { locks: { request: lockRequest } });
  context.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

describe('extension account session commitment', () => {
  it('refuses noncanonical refresh bytes even when the access claims are valid', async context => {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(`${canonical.slice(0, -1)}B`));
    await expect(signingIn).resolves.toStrictEqual({ kind: 'signedOut', reason: 'issuer' });
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(network.revocations).toStrictEqual([]);
  });

  it('revokes the issued grant without committing a session when exchange finishes after abort', async context => {
    setup(context);
    const network = installNetwork();
    const controller = new AbortController();
    const signingIn = signInUts(dev, identity, controller.signal);
    await network.arrived;
    controller.abort();
    network.respond(tokenResponse(canonical));
    await expect(signingIn).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(network.revocations).toStrictEqual([canonical]);
  });

  it('retains only the abandoned credential for revocation retry when the issuer is unavailable', async context => {
    setup(context);
    const offline = installNetwork(503);
    const controller = new AbortController();
    const signingIn = signInUts(dev, identity, controller.signal);
    await offline.arrived;
    controller.abort();
    offline.respond(tokenResponse(canonical));
    await expect(signingIn).resolves.toStrictEqual({
      grantId: null,
      kind: 'revocationPending',
    });
    const pending = {
      grantId: null,
      kind: 'revoking',
      refreshToken: canonical,
    } satisfies Parameters<typeof writeSession>[1];
    expect(store.writeSession.mock.calls).toStrictEqual([['development', pending]]);
    const online = installNetwork();
    await expect(signOutUts(dev, null)).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(online.revocations).toStrictEqual([canonical]);
    expect(store.writeSession.mock.calls).toStrictEqual([
      ['development', pending],
      ['development'],
    ]);
  });

  it('stores a signed-in grant in the selected environment only', async context => {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    await expect(signingIn).resolves.toMatchObject({ kind: 'signedIn' });
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
    expect(store.writeSession.mock.calls.map(([environment]) => environment)).toStrictEqual([
      'development',
    ]);
    expect(sessions.has('production')).toBe(false);
  });

  it('checks a grant it already read without reading the store again', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const urls: string[] = [];
    vi.stubGlobal('fetch', refreshFetcher(urls, grantId));
    expectSignedIn(
      await signInUts(dev, identity, new AbortController().signal),
      'synthetic@example.test'
    );
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
    expect(urls).toStrictEqual([`${dev.issuer}/token`, `${dev.resource}/api/profile`]);
  });

  it('serves the profile read the sign-in minted', async context => {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    const signed = await signingIn;
    expect(signed.kind).toBe('signedIn');
    if (signed.kind !== 'signedIn') {
      throw new Error('expected a signed-in status');
    }
    const requestsAfterSignIn = network.urls.length;

    const profile = await utsAccessToken(dev, 'kilo-api:profile.read', {
      account: { grantId: signed.grantId, subject },
      signal: new AbortController().signal,
    });

    expect(network.urls).toHaveLength(requestsAfterSignIn);
    const [, encoded] = z
      .tuple([z.literal('header'), z.string(), z.literal('signature')])
      .parse(profile.split('.'));
    const payload = attributesSchema.parse(
      JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    );
    expect(payload).toMatchObject({
      aud: 'kilo-api',
      scope: 'kilo-api:profile.read',
    });
  });

  it('mints one scope from its own resource when the cached token enters its window', async context => {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    const signed = await signingIn;
    expect(signed.kind).toBe('signedIn');
    if (signed.kind !== 'signedIn') {
      throw new Error('expected a signed-in status');
    }
    const account = { grantId: signed.grantId, subject };
    store.writeSession.mockClear();
    const requests: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      requests.push(body);
      const tokenScope = 'kilo-gateway:inference';
      const token = accessToken('development', account.grantId, tokenScope);
      return Response.json({
        access_token: token,
        expires_in: 600,
        issued_tokens: [
          {
            access_token: token,
            audience: 'kilo-gateway',
            expires_in: 600,
            scope: tokenScope,
            token_type: 'Bearer',
          },
        ],
        scope: tokenScope,
        token_type: 'Bearer',
      });
    });
    vi.useFakeTimers({ now: Date.now() + 10 * 60 * 1000 });
    const token = await utsAccessToken(dev, 'kilo-gateway:inference', {
      account,
      signal: new AbortController().signal,
    });
    vi.useRealTimers();

    expect(requests[0]?.getAll('resource')).toStrictEqual([dev.gatewayResource]);
    expect(requests[0]?.get('scope')).toBe('kilo-gateway:inference');
    const [, encoded] = z
      .tuple([z.literal('header'), z.string(), z.literal('signature')])
      .parse(token.split('.'));
    expect(
      attributesSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')))
    ).toMatchObject({ aud: 'kilo-gateway', scope: 'kilo-gateway:inference' });
    // A first-party refresh keeps its grant, so it never rewrites the stored refresh credential.
    expect(store.writeSession).not.toHaveBeenCalled();
  });

  it('refuses a token for a grant that is no longer the stored one', async context => {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    await expect(signingIn).resolves.toMatchObject({ kind: 'signedIn' });

    await expect(
      utsAccessToken(dev, 'kilo-gateway:inference', {
        account: { grantId: crypto.randomUUID(), subject },
        signal: new AbortController().signal,
      })
    ).rejects.toMatchObject({ reason: 'expired' });
  });

  it('refreshes at the selected environment’s issuer only', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const urls: string[] = [];
    vi.stubGlobal('fetch', refreshFetcher(urls, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    expect(urls).toStrictEqual([`${dev.issuer}/token`, `${dev.resource}/api/profile`]);
    expect(store.writeSession).not.toHaveBeenCalled();
  });

  it('returns a recoverable storage outcome when the credential store cannot be read', async context => {
    setup(context);
    store.readSession.mockRejectedValueOnce(new Error('indexedDB unavailable'));

    await expect(checkUtsSession(dev, new AbortController().signal)).resolves.toStrictEqual({
      canSignOut: false,
      kind: 'unavailable',
      storage: 'unreadable',
    });
  });

  it('cannot see or refresh the other environment’s grant', async context => {
    setup(context);
    const keys = await generateDeviceKey();
    sessions.set('production', {
      account: { grantId: crypto.randomUUID(), subject },
      keys,
      kind: 'active',
      refreshToken: canonical,
    });
    const network = installNetwork();
    await expect(checkUtsSession(dev, new AbortController().signal)).resolves.toStrictEqual({
      kind: 'signedOut',
    });
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
    expect(network.urls).toStrictEqual([]);
    expect(sessions.has('production')).toBe(true);
  });

  it('leaves a newer grant untouched when a stale sign-out names another grant', async context => {
    setup(context);
    const keys = await generateDeviceKey();
    const newer = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId: newer, subject },
      keys,
      kind: 'active',
      refreshToken: canonical,
    });
    const network = installNetwork();
    await expect(signOutUts(dev, crypto.randomUUID())).resolves.toStrictEqual({
      kind: 'signedOut',
    });
    expect(network.urls).toStrictEqual([]);
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(sessions.get('development')).toMatchObject({ kind: 'active' });
  });

  it('revokes the grant the transition signed out', async context => {
    setup(context);
    const keys = await generateDeviceKey();
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys,
      kind: 'active',
      refreshToken: canonical,
    });
    const network = installNetwork();
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(network.urls).toStrictEqual([`${dev.issuer}/revoke`]);
    expect(network.revocations).toStrictEqual([canonical]);
    expect(sessions.has('development')).toBe(false);
  });

  it('mints distinct scopes concurrently without an exclusive session lock', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const pending: { respond: (response: Response) => void; scope: string }[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      const deferred = Promise.withResolvers<Response>();
      pending.push({ respond: deferred.resolve, scope: String(body.get('scope')) });
      return deferred.promise;
    });
    const account = { grantId, subject };
    const first = utsAccessToken(dev, 'kilo-gateway:inference', {
      account,
      signal: new AbortController().signal,
    });
    const second = utsAccessToken(dev, 'kilo-api:profile.read', {
      account,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => {
      expect(pending).toHaveLength(2);
    });
    expect(lockCalls).toStrictEqual([]);
    for (const request of pending) {
      request.respond(scopedTokenResponse(request.scope, grantId));
    }
    await expect(first).resolves.toBeTypeOf('string');
    await expect(second).resolves.toBeTypeOf('string');
  });

  it('does not hold the session lock across a background session check', async context => {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    const signed = await signingIn;
    if (signed.kind !== 'signedIn') {
      throw new Error('expected a signed-in status');
    }
    lockCalls.length = 0;
    const token = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === '/token') {
        arrived.resolve();
        return token.promise;
      }
      return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    expect(lockCalls).toStrictEqual([]);
    let cachedResolved = false;
    const cached = (async () => {
      const value = await utsAccessToken(dev, 'kilo-api:profile.read', {
        account: { grantId: signed.grantId, subject },
        signal: new AbortController().signal,
      });
      cachedResolved = true;
      return value;
    })();
    await vi.waitFor(() => {
      expect(cachedResolved).toBe(true);
    });
    expect(lockCalls).toStrictEqual([]);
    token.resolve(tokenResponse(canonical, signed.grantId));
    expectSignedIn(await checking, 'synthetic@example.test');
    await expect(cached).resolves.toBeTypeOf('string');
  });

  it('coalesces same-scope mints and isolates each caller’s abort signal', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const tokenRequests: string[] = [];
    const deferred = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      tokenRequests.push(String(body.get('scope')));
      return deferred.promise;
    });
    const account = { grantId, subject };
    const aborted = new AbortController();
    const first = utsAccessToken(dev, 'kilo-gateway:inference', {
      account,
      signal: aborted.signal,
    });
    const second = utsAccessToken(dev, 'kilo-gateway:inference', {
      account,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => {
      expect(tokenRequests).toHaveLength(1);
    });
    aborted.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(tokenRequests).toHaveLength(1);
    deferred.resolve(scopedTokenResponse('kilo-gateway:inference', grantId));
    await expect(second).resolves.toBeTypeOf('string');
    expect(tokenRequests).toHaveLength(1);
  });

  it('does not delete a newer active grant when a stale refresh reports expired', async context => {
    setup(context);
    const staleGrant = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId: staleGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const arrived = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', () => {
      arrived.resolve();
      return response.promise;
    });
    const pending = utsAccessToken(dev, scope, {
      account: { grantId: staleGrant, subject },
      signal: new AbortController().signal,
    });
    await arrived.promise;
    const newer = {
      account: { grantId: crypto.randomUUID(), subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: canonical,
    };
    sessions.set('development', newer);
    response.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    expect(sessions.get('development')).toBe(newer);
  });

  it('does not delete a durable revoking record when a stale refresh reports expired', async context => {
    setup(context);
    const staleGrant = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId: staleGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const arrived = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', () => {
      arrived.resolve();
      return response.promise;
    });
    const pending = utsAccessToken(dev, scope, {
      account: { grantId: staleGrant, subject },
      signal: new AbortController().signal,
    });
    await arrived.promise;
    const revoking = { grantId: staleGrant, kind: 'revoking' as const, refreshToken: canonical };
    sessions.set('development', revoking);
    response.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    expect(sessions.get('development')).toBe(revoking);
  });

  it('does not overwrite a newer grant’s cached token from a stale in-flight mint', async context => {
    setup(context);
    const newerGrant = crypto.randomUUID();
    const staleGrant = crypto.randomUUID();
    const newerAccount = { grantId: newerGrant, subject };
    const newerSession = {
      account: newerAccount,
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: canonical,
    };
    sessions.set('development', newerSession);
    let phase = 0;
    let tokenRequests = 0;
    const arrived = Promise.withResolvers<void>();
    const staleResponse = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      const tokenScope = String(body.get('scope'));
      tokenRequests += 1;
      if (phase === 1) {
        arrived.resolve();
        return staleResponse.promise;
      }
      return scopedTokenResponse(tokenScope, newerGrant);
    });
    const newerToken = await utsAccessToken(dev, 'kilo-gateway:inference', {
      account: newerAccount,
      signal: new AbortController().signal,
    });
    expect(tokenRequests).toBe(1);
    sessions.set('development', {
      account: { grantId: staleGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    phase = 1;
    const stale = utsAccessToken(dev, 'kilo-gateway:inference', {
      account: { grantId: staleGrant, subject },
      signal: new AbortController().signal,
    });
    await arrived.promise;
    sessions.set('development', newerSession);
    phase = 2;
    staleResponse.resolve(scopedTokenResponse('kilo-gateway:inference', staleGrant));
    await expect(stale).resolves.toBeTypeOf('string');
    const cached = await utsAccessToken(dev, 'kilo-gateway:inference', {
      account: newerAccount,
      signal: new AbortController().signal,
    });
    expect(cached).toBe(newerToken);
    expect(tokenRequests).toBe(2);
  });

  it('deletes an expired stored grant during sign-in without re-requesting its own lock', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const arrived = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', () => {
      arrived.resolve();
      return response.promise;
    });
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await arrived.promise;
    response.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(signingIn).resolves.toStrictEqual({ kind: 'signedOut', reason: 'expired' });
    expect(sessions.has('development')).toBe(false);
  });

  it('does not report a signed-in grant after signOutUts ends it during a session check', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const token = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    let profileCalls = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/token') {
        arrived.resolve();
        return token.promise;
      }
      if (path === '/revoke') {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      profileCalls += 1;
      return Promise.resolve(
        Response.json({ user: { email: 'synthetic@example.test', id: subject } })
      );
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    token.resolve(tokenResponse(undefined, grantId));
    await expect(checking).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(profileCalls).toBe(0);
  });

  it('does not return a signed-in status when signOutUts ends the grant during the profile read', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const profile = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/token') {
        return Promise.resolve(tokenResponse(undefined, grantId));
      }
      if (path === '/revoke') {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      arrived.resolve();
      return profile.promise;
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    profile.resolve(Response.json({ user: { email: 'synthetic@example.test', id: subject } }));
    await expect(checking).resolves.toStrictEqual({ kind: 'signedOut' });
  });

  it('reports the replacement grant when an expired check finds its grant was replaced', async context => {
    setup(context);
    const staleGrant = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId: staleGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const firstToken = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    let tokenRequests = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname !== '/token') {
        return Promise.resolve(
          Response.json({ user: { email: 'synthetic@example.test', id: subject } })
        );
      }
      tokenRequests += 1;
      if (tokenRequests === 1) {
        arrived.resolve();
        return firstToken.promise;
      }
      return Promise.resolve(tokenResponse(undefined, newer.account.grantId));
    });
    const newer = {
      account: { grantId: crypto.randomUUID(), subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: canonical,
    };
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    sessions.set('development', newer);
    firstToken.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const status = await checking;
    expectSignedIn(status, 'synthetic@example.test');
    expect(status).toMatchObject({ grantId: newer.account.grantId });
    expect(sessions.get('development')).toBe(newer);
  });

  it('serves an uncached access token while a background session check is in flight', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const pending: ((response: Response) => void)[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname !== '/token') {
        return Promise.resolve(
          Response.json({ user: { email: 'synthetic@example.test', id: subject } })
        );
      }
      const deferred = Promise.withResolvers<Response>();
      pending.push(response => {
        deferred.resolve(response);
      });
      return deferred.promise;
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await vi.waitFor(() => {
      expect(pending).toHaveLength(1);
    });
    const token = utsAccessToken(dev, 'kilo-gateway:inference', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => {
      expect(pending).toHaveLength(2);
    });
    expect(lockCalls).toStrictEqual([]);
    const [checkRequest, tokenRequest] = pending;
    if (checkRequest === undefined || tokenRequest === undefined) {
      throw new Error('expected two token requests');
    }
    tokenRequest(scopedTokenResponse('kilo-gateway:inference', grantId));
    await expect(token).resolves.toBeTypeOf('string');
    checkRequest(tokenResponse(undefined, grantId));
    expectSignedIn(await checking, 'synthetic@example.test');
  });

  it('does not cache a token minted before signOutUts advanced the invalidation epoch', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    const stored = {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: canonical,
    };
    sessions.set('development', stored);
    const firstToken = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    let tokenRequests = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/revoke') {
        return new Response(null, { status: 200 });
      }
      if (path !== '/token') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      const body = new URLSearchParams(await request.text());
      tokenRequests += 1;
      if (tokenRequests === 1) {
        arrived.resolve();
        return firstToken.promise;
      }
      return scopedTokenResponse(String(body.get('scope')), grantId);
    });
    const account = { grantId, subject };
    const stale = utsAccessToken(dev, 'kilo-gateway:inference', {
      account,
      signal: new AbortController().signal,
    });
    await arrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    sessions.set('development', stored);
    firstToken.resolve(scopedTokenResponse('kilo-gateway:inference', grantId));
    await expect(stale).resolves.toBeTypeOf('string');
    await expect(
      utsAccessToken(dev, 'kilo-gateway:inference', {
        account,
        signal: new AbortController().signal,
      })
    ).resolves.toBeTypeOf('string');
    expect(tokenRequests).toBe(2);
  });

  it('keeps a newer active grant’s cached tokens when a stale caller is refused', async context => {
    setup(context);
    const newerGrant = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    let tokenRequests = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      tokenRequests += 1;
      return scopedTokenResponse(String(body.get('scope')), newerGrant);
    });
    const newerAccount = { grantId: newerGrant, subject };
    const first = await utsAccessToken(dev, 'kilo-gateway:inference', {
      account: newerAccount,
      signal: new AbortController().signal,
    });
    await expect(
      utsAccessToken(dev, 'kilo-gateway:inference', {
        account: { grantId: crypto.randomUUID(), subject },
        signal: new AbortController().signal,
      })
    ).rejects.toMatchObject({ reason: 'expired' });
    await expect(
      utsAccessToken(dev, 'kilo-gateway:inference', {
        account: newerAccount,
        signal: new AbortController().signal,
      })
    ).resolves.toBe(first);
    expect(tokenRequests).toBe(1);
  });

  it('honors an abort that arrives while the stored session is being read', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    const stored = {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: canonical,
    };
    const read = Promise.withResolvers<typeof stored>();
    store.readSession.mockReturnValueOnce(read.promise);
    let tokenRequests = 0;
    vi.stubGlobal('fetch', () => {
      tokenRequests += 1;
      return Promise.resolve(scopedTokenResponse('kilo-gateway:inference', grantId));
    });
    const controller = new AbortController();
    const pending = utsAccessToken(dev, 'kilo-gateway:inference', {
      account: { grantId, subject },
      signal: controller.signal,
    });
    controller.abort();
    read.resolve(stored);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(tokenRequests).toBe(0);
  });

  it('revokes through the selected environment’s issuer only', async context => {
    setup(context);
    sessions.set('development', { kind: 'revoking', refreshToken: canonical });
    sessions.set('production', { kind: 'revoking', refreshToken: canonical });
    const network = installNetwork();
    await expect(signOutUts(production, null)).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(network.urls).toStrictEqual([`${production.issuer}/revoke`]);
    expect(sessions.has('production')).toBe(false);
    expect(sessions.has('development')).toBe(true);
  });
});

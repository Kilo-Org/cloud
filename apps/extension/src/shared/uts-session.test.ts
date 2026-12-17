/* eslint-disable max-lines, vitest/max-expects, vitest/no-conditional-in-test -- one suite covers the extension session's commit, refresh and per-scope token supply */
import { UTS_REFRESH_TOKEN_PREFIX, encodeBase64Url } from '@kilocode/uts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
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
import { utsSessionStore } from './uts-session-store';
import { UTS_TARGETS } from './uts-target';

const store = vi.hoisted(() => ({
  listeners: new Map<string, Set<() => void>>(),
  readSession: vi.fn<typeof readSession>(),
  writeSession: vi.fn<typeof writeSession>(),
}));
vi.mock(import('./uts-session-store'), async original => {
  const actual = await original();
  return {
    ...actual,
    onSessionChange: (environment: string, listener: () => void) => {
      const listeners = store.listeners.get(environment) ?? new Set<() => void>();
      listeners.add(listener);
      store.listeners.set(environment, listeners);
      return () => {
        listeners.delete(listener);
      };
    },
    readSession: store.readSession,
    writeSession: store.writeSession,
  };
});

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
    iss: environment === 'production' ? production.issuer : issuer,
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
  sid: string = crypto.randomUUID(),
  environment: UtsEnvironment = 'development'
): Response {
  const issued = UTS_CHECK_IN_SCOPES.map(tokenScope => ({
    access_token: accessToken(environment, sid, tokenScope),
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

function scopedTokenResponse(
  tokenScope: string,
  sid: string,
  environment: UtsEnvironment = 'development'
): Response {
  const token = accessToken(environment, sid, tokenScope);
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

function notifyLocalSessionChange(environment: UtsEnvironment): void {
  for (const listener of store.listeners.get(environment) ?? []) {
    listener();
  }
}

async function broadcastSessionChange(environment: UtsEnvironment): Promise<void> {
  const channel = new BroadcastChannel(utsSessionStore(environment));
  channel.postMessage('changed');
  await new Promise(resolve => setTimeout(resolve, 20));
  channel.close();
}

function expectSignedIn(status: UtsSessionStatus, email: string): void {
  expect(status).toMatchObject({ email, kind: 'signedIn' });
  if (status.kind !== 'signedIn') {
    throw new Error('Expected a signed-in status');
  }
  expect(status.recheckAt).toBeGreaterThan(Date.now());
}

function lockRequest(
  _name: string,
  input: { signal: AbortSignal } | (() => Promise<unknown>),
  work?: () => Promise<unknown>
): Promise<unknown> {
  if (typeof input === 'function') {
    return input();
  }
  input.signal.throwIfAborted();
  if (work === undefined) {
    throw new Error('Expected a lock function');
  }
  return work();
}

const sessions = new Map<string, Awaited<ReturnType<typeof readSession>>>();
const attributesSchema = z.object({ aud: z.string(), scope: z.string() }).loose();

function setup(context: TestContext): void {
  vi.resetAllMocks();
  sessions.clear();
  for (const listeners of store.listeners.values()) {
    for (const listener of listeners) {
      listener();
    }
  }
  store.readSession.mockImplementation(environment => Promise.resolve(sessions.get(environment)));
  store.writeSession.mockImplementation((environment, record) => {
    if (record === undefined) {
      sessions.delete(environment);
    } else {
      sessions.set(environment, record);
    }
    return Promise.resolve();
  });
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

describe('verified active grant cache', () => {
  async function signInFor(context: TestContext) {
    setup(context);
    const network = installNetwork();
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    const signed = await signingIn;
    if (signed.kind !== 'signedIn') {
      throw new Error('expected a signed-in status');
    }
    return { account: { grantId: signed.grantId, subject }, network };
  }

  it('does not cache a grant when an invalidation races the first cold read', async context => {
    setup(context);
    const keys = await generateDeviceKey();
    const grantId = crypto.randomUUID();
    const stale = {
      account: { grantId, subject },
      keys,
      kind: 'active' as const,
      refreshToken: canonical,
    };
    sessions.set('production', stale);
    const read = Promise.withResolvers<Awaited<ReturnType<typeof readSession>>>();
    let firstRead = true;
    store.readSession.mockImplementation(environment => {
      if (environment === 'production' && firstRead) {
        firstRead = false;
        return read.promise;
      }
      return Promise.resolve(sessions.get(environment));
    });
    vi.stubGlobal('fetch', () =>
      Promise.resolve(scopedTokenResponse(scope, grantId, 'production'))
    );
    const account = { grantId, subject };
    const pending = utsAccessToken(production, scope, {
      account,
      signal: new AbortController().signal,
    });
    expect(store.readSession.mock.calls).toStrictEqual([['production']]);
    sessions.delete('production');
    await broadcastSessionChange('production');
    read.resolve(stale);
    await pending;
    await expect(
      utsAccessToken(production, scope, { account, signal: new AbortController().signal })
    ).rejects.toMatchObject({ reason: 'expired' });
    expect(store.readSession.mock.calls).toStrictEqual([['production'], ['production']]);
  });

  it('reuses the verified grant without re-reading the store on repeated token requests', async context => {
    const { account } = await signInFor(context);
    store.readSession.mockClear();
    const mintedScopes: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      const requested = body.get('scope') ?? scope;
      mintedScopes.push(requested);
      return scopedTokenResponse(requested, account.grantId);
    });
    await utsAccessToken(dev, 'kilo-gateway:inference', {
      account,
      signal: new AbortController().signal,
    });
    await utsAccessToken(dev, 'kilo-api:exa.search', {
      account,
      signal: new AbortController().signal,
    });
    expect(mintedScopes).toStrictEqual(['kilo-gateway:inference', 'kilo-api:exa.search']);
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
  });

  it('invalidates the cached grant on a cross-document session change', async context => {
    const { account } = await signInFor(context);
    await utsAccessToken(dev, scope, { account, signal: new AbortController().signal });
    sessions.delete('development');
    await broadcastSessionChange('development');
    await expect(
      utsAccessToken(dev, scope, { account, signal: new AbortController().signal })
    ).rejects.toMatchObject({ reason: 'expired' });
  });

  it('invalidates the cached grant on a same-document session change', async context => {
    const { account } = await signInFor(context);
    await utsAccessToken(dev, scope, { account, signal: new AbortController().signal });
    sessions.delete('development');
    notifyLocalSessionChange('development');
    await expect(
      utsAccessToken(dev, scope, { account, signal: new AbortController().signal })
    ).rejects.toMatchObject({ reason: 'expired' });
  });

  it('re-reads the stored session and rejects once the verified grant TTL expires', async context => {
    const { account } = await signInFor(context);
    await utsAccessToken(dev, scope, { account, signal: new AbortController().signal });
    sessions.delete('development');
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000 });
    try {
      await expect(
        utsAccessToken(dev, scope, { account, signal: new AbortController().signal })
      ).rejects.toMatchObject({ reason: 'expired' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps verified grants and invalidations isolated per environment', async context => {
    setup(context);
    const keys = await generateDeviceKey();
    const devGrant = crypto.randomUUID();
    const prodGrant = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId: devGrant, subject },
      keys,
      kind: 'active',
      refreshToken: canonical,
    });
    sessions.set('production', {
      account: { grantId: prodGrant, subject },
      keys,
      kind: 'active',
      refreshToken: canonical,
    });
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const productionCall = url.startsWith(production.issuer);
      return Promise.resolve(
        scopedTokenResponse(
          scope,
          productionCall ? prodGrant : devGrant,
          productionCall ? 'production' : 'development'
        )
      );
    });
    const devAccount = { grantId: devGrant, subject };
    const prodAccount = { grantId: prodGrant, subject };
    await utsAccessToken(dev, scope, {
      account: devAccount,
      signal: new AbortController().signal,
    });
    await utsAccessToken(production, scope, {
      account: prodAccount,
      signal: new AbortController().signal,
    });

    store.readSession.mockClear();
    notifyLocalSessionChange('production');
    await utsAccessToken(production, scope, {
      account: prodAccount,
      signal: new AbortController().signal,
    });
    expect(store.readSession.mock.calls).toStrictEqual([['production']]);

    store.readSession.mockClear();
    notifyLocalSessionChange('development');
    await utsAccessToken(production, scope, {
      account: prodAccount,
      signal: new AbortController().signal,
    });
    expect(store.readSession).not.toHaveBeenCalled();
    await utsAccessToken(dev, scope, {
      account: devAccount,
      signal: new AbortController().signal,
    });
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
  });
});

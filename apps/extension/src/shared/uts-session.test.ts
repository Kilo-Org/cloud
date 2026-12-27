/* eslint-disable max-lines, vitest/max-expects, vitest/no-conditional-in-test, promise/avoid-new, promise/always-return, promise/no-multiple-resolved, promise/prefer-await-to-then, typescript/prefer-promise-reject-errors -- one suite covers the extension session's commit, refresh and batched per-scope token supply; the fake lock queue needs raw promises */
import {
  UTS_REFRESH_TOKEN_PREFIX,
  decodeBase64Url,
  encodeBase64Url,
} from '@kilocode/uts-contracts';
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
import { sessionChanges, utsSessionStore } from './uts-session-store';
import type { readSession, writeSession } from './uts-session-store';
import { UTS_TARGETS } from './uts-target';
import { EXTENSION_UTS_SCOPE_LIST } from './uts-scopes';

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
  const tokenIssuer = environment === 'production' ? production.issuer : issuer;
  const claims = {
    aud: tokenScope.slice(0, tokenScope.indexOf(':')),
    client_id: 'kilo-extension',
    env: environment,
    exp: now + 600,
    iat: now,
    iss: tokenIssuer,
    jti: crypto.randomUUID(),
    scope: tokenScope,
    sid,
    sub: subject,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  return `header.${payload}.signature`;
}

function scopedTokenResponse(scopes: string[], grantId: string): Response {
  const issued = scopes.map(tokenScope => ({
    access_token: accessToken('development', grantId, tokenScope),
    audience: tokenScope.slice(0, tokenScope.indexOf(':')),
    expires_in: 600,
    scope: tokenScope,
    token_type: 'Bearer' as const,
  }));
  const [first] = issued;
  if (first === undefined) {
    throw new Error('expected at least one scope');
  }
  return Response.json({
    access_token: first.access_token,
    expires_in: 600,
    issued_tokens: issued,
    scope: first.scope,
    token_type: 'Bearer',
  });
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

type LockMode = 'exclusive' | 'shared';
interface LockOptions {
  readonly mode?: LockMode;
  readonly signal?: AbortSignal;
}

function lockRequest(
  _name: string,
  input: LockOptions | (() => Promise<unknown>),
  work?: () => Promise<unknown>
): Promise<unknown> {
  if (typeof input === 'function') {
    return input();
  }
  input.signal?.throwIfAborted();
  if (work === undefined) {
    throw new Error('Expected a lock function');
  }
  return work();
}

interface LockEntry {
  readonly cleanup: () => void;
  readonly mode: LockMode;
  readonly reject: (reason: AbortSignal['reason']) => void;
  readonly resolve: (value: unknown) => void;
  readonly signal: AbortSignal;
  readonly work: () => Promise<unknown>;
}

function installLockQueue(): void {
  const queues = new Map<string, LockEntry[]>();
  const active = new Map<string, { readers: number; writer: boolean }>();
  const scheduled = new Set<string>();

  const canGrant = (name: string, mode: LockMode): boolean => {
    const state = active.get(name);
    if (state === undefined) {
      return true;
    }
    return mode === 'shared' ? !state.writer : !state.writer && state.readers === 0;
  };

  const release = (name: string, mode: LockMode): void => {
    const state = active.get(name);
    if (state === undefined) {
      return;
    }
    if (mode === 'shared') {
      state.readers -= 1;
    } else {
      state.writer = false;
    }
    if (state.readers === 0 && !state.writer) {
      active.delete(name);
    }
  };

  const flushNow = (name: string): void => {
    const queue = queues.get(name);
    if (queue === undefined) {
      return;
    }
    // eslint-disable-next-line no-unmodified-loop-condition -- entries are shifted from the queue in the loop body.
    while (queue.length > 0) {
      const [entry] = queue;
      if (entry === undefined) {
        break;
      }
      if (entry.signal.aborted) {
        queue.shift();
        entry.reject(entry.signal.reason);
        // eslint-disable-next-line no-continue -- next queued lock holder.
        continue;
      }
      if (!canGrant(name, entry.mode)) {
        break;
      }
      queue.shift();
      entry.cleanup();
      const state = active.get(name) ?? { readers: 0, writer: false };
      if (entry.mode === 'shared') {
        state.readers += 1;
      } else {
        state.writer = true;
      }
      active.set(name, state);
      let result: Promise<unknown> = Promise.resolve();
      try {
        result = Promise.resolve(entry.work());
      } catch (error) {
        release(name, entry.mode);
        entry.reject(error);
        // eslint-disable-next-line no-continue -- next queued lock holder.
        continue;
      }
      void result.then(entry.resolve, entry.reject).finally(() => {
        release(name, entry.mode);
        flush(name);
      });
    }
    if (queue.length === 0) {
      queues.delete(name);
    }
  };

  const flush = (name: string): void => {
    if (scheduled.has(name)) {
      return;
    }
    const queue = queues.get(name);
    if (queue === undefined || queue.length === 0) {
      queues.delete(name);
      return;
    }
    scheduled.add(name);
    queueMicrotask(() => {
      scheduled.delete(name);
      flushNow(name);
    });
  };

  const request = (
    name: string,
    input: LockOptions | (() => Promise<unknown>),
    work?: () => Promise<unknown>
  ): Promise<unknown> => {
    const callback = typeof input === 'function' ? input : work;
    if (callback === undefined) {
      throw new Error('Expected a lock function');
    }
    const mode: LockMode = typeof input === 'function' ? 'exclusive' : (input.mode ?? 'exclusive');
    const signal =
      typeof input === 'function'
        ? new AbortController().signal
        : (input.signal ?? new AbortController().signal);
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      function onAbort(): void {
        const queue = queues.get(name);
        const index = queue?.indexOf(entry) ?? -1;
        if (index === -1) {
          return;
        }
        queue?.splice(index, 1);
        entry.reject(signal.reason);
        flush(name);
      }
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      const entry: LockEntry = {
        cleanup,
        mode,
        reject: reason => {
          cleanup();
          reject(reason);
        },
        resolve: value => {
          cleanup();
          resolve(value);
        },
        signal,
        work: callback,
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const queue = queues.get(name) ?? [];
      queue.push(entry);
      queues.set(name, queue);
      flush(name);
    });
  };
  vi.stubGlobal('navigator', { locks: { request } });
}

function scopedTokenFetcher(
  requests: string[][],
  grantId: string,
  environment = 'development'
): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    switch (new URL(request.url).pathname) {
      case '/token': {
        const body = new URLSearchParams(await request.text());
        const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
        requests.push(scopes);
        const issued = scopes.map(tokenScope => ({
          access_token: accessToken(environment, grantId, tokenScope),
          audience: tokenScope.slice(0, tokenScope.indexOf(':')),
          expires_in: 600,
          scope: tokenScope,
          token_type: 'Bearer' as const,
        }));
        const [first] = issued;
        if (first === undefined) {
          throw new Error('expected at least one scope');
        }
        return Response.json({
          access_token: first.access_token,
          expires_in: 600,
          issued_tokens: issued,
          scope: first.scope,
          token_type: 'Bearer',
        });
      }
      case '/api/profile': {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      default: {
        throw new Error('Unexpected request');
      }
    }
  };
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
    expect(store.readSession.mock.calls).toStrictEqual([
      ['development'],
      ['development'],
      ['development'],
    ]);
    expect(store.writeSession.mock.calls.map(([environment]) => environment)).toStrictEqual([
      'development',
    ]);
    expect(sessions.has('production')).toBe(false);
  });

  it('checks a stored grant without starting a new authorization', async context => {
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
    expect(store.readSession.mock.calls).toStrictEqual([['development'], ['development']]);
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

  it('expires the stored grant and clears its cache when the post-refusal read fails', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const warmRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(warmRequests, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    const record = sessions.get('development');
    if (record === undefined) {
      throw new Error('expected an active session');
    }
    store.writeSession.mockClear();

    const failureRequests: string[][] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      failureRequests.push((body.get('scope') ?? '').split(' ').filter(Boolean));
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    });
    store.readSession
      .mockResolvedValueOnce(record)
      .mockRejectedValueOnce(new Error('indexedDB unavailable'));
    await expect(checkUtsSession(dev, new AbortController().signal)).resolves.toStrictEqual({
      kind: 'signedOut',
      reason: 'expired',
    });
    expect(failureRequests).toHaveLength(1);
    expect(store.writeSession.mock.calls).toStrictEqual([['development']]);
    expect(sessions.has('development')).toBe(false);

    sessions.set('development', record);
    const remintRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(remintRequests, grantId));
    const account = { grantId, subject };
    const { signal } = new AbortController();
    await utsAccessToken(dev, scope, { account, signal });
    expect(remintRequests).toStrictEqual([[scope]]);
  });

  it('returns the replacement grant when the post-refusal revalidation read fails', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    const oldRecord = {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: canonical,
    };
    sessions.set('development', oldRecord);
    const newerGrant = crypto.randomUUID();
    const newer = {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    const tokenRequests: string[][] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      if (path !== '/token') {
        throw new Error('Unexpected request');
      }
      const body = new URLSearchParams(await request.text());
      const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
      tokenRequests.push(scopes);
      if (tokenRequests.length === 1) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      return scopedTokenResponse(scopes, newerGrant);
    });
    store.readSession
      .mockResolvedValueOnce(oldRecord)
      .mockRejectedValueOnce(new Error('indexedDB unavailable'))
      .mockImplementationOnce(() => {
        sessions.set('development', newer);
        return Promise.resolve(newer);
      });

    await expect(checkUtsSession(dev, new AbortController().signal)).resolves.toMatchObject({
      grantId: newerGrant,
      kind: 'signedIn',
    });
    expect(tokenRequests).toHaveLength(2);
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(sessions.get('development')).toStrictEqual(newer);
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

describe('batched access token supply', () => {
  const startupScopes = [
    'kilo-api:cloud-agent.session-history.hydrate',
    'kilo-api:cloud-agent.sessions.read',
    'kilo-gateway:inference',
    'kilo-api:model-preferences.read',
    'kilo-api:organizations.read',
    'kilo-api:profile.read',
  ];

  async function installActiveGrant(grantId: string): Promise<void> {
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
  }

  it('warms every sidepanel startup scope in one check-in mint', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));

    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );

    expect(UTS_CHECK_IN_SCOPES).toHaveLength(startupScopes.length);
    expect(UTS_CHECK_IN_SCOPES.length).toBeLessThanOrEqual(8);
    expect(new Set(UTS_CHECK_IN_SCOPES)).toStrictEqual(new Set(startupScopes));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.toSorted()).toStrictEqual([...startupScopes].toSorted());
  });

  it('coalesces concurrent token requests into one deduplicated mint and revalidates the grant once', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const searchScope = 'kilo-api:exa.search';

    const [first, second, third] = await Promise.all([
      utsAccessToken(dev, writeScope, { account, signal }),
      utsAccessToken(dev, searchScope, { account, signal }),
      utsAccessToken(dev, writeScope, { account, signal }),
    ]);

    expect(first).toBe(third);
    expect(second).not.toBe(first);
    expect(store.readSession.mock.calls).toStrictEqual([['development'], ['development']]);
    expect(requests).toStrictEqual([[writeScope, searchScope]]);
  });

  it('awaits an in-flight mint for the same scope without issuing a duplicate refresh', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const pending = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    const requests: string[][] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
      requests.push(scopes);
      arrived.resolve();
      return pending.promise;
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const first = utsAccessToken(dev, writeScope, { account, signal });
    await arrived.promise;
    const second = utsAccessToken(dev, writeScope, { account, signal });
    await vi.waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- Single-call queue read reads clearer as once.
      expect(store.readSession).toHaveBeenCalledOnce();
    });
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(requests).toStrictEqual([[writeScope]]);
    pending.resolve(scopedTokenResponse([writeScope], grantId));
    const [firstToken, secondToken] = await Promise.all([first, second]);
    expect(firstToken).toBe(secondToken);
    expect(requests).toStrictEqual([[writeScope]]);
  });

  it('splits more than eight uncached scopes into bounded mint requests', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));
    const account = { grantId, subject };
    const { signal } = new AbortController();

    const tokens = await Promise.all(
      EXTENSION_UTS_SCOPE_LIST.map(tokenScope =>
        utsAccessToken(dev, tokenScope, { account, signal })
      )
    );

    expect(tokens).toHaveLength(EXTENSION_UTS_SCOPE_LIST.length);
    expect(EXTENSION_UTS_SCOPE_LIST.length).toBeGreaterThan(8);
    expect(requests.map(scopes => scopes.length)).toStrictEqual(
      Array.from({ length: Math.ceil(EXTENSION_UTS_SCOPE_LIST.length / 8) }, (_unused, index) =>
        Math.min(8, EXTENSION_UTS_SCOPE_LIST.length - index * 8)
      )
    );
    expect(requests.flat().toSorted()).toStrictEqual([...EXTENSION_UTS_SCOPE_LIST].toSorted());
  });

  it('rejects an aborted caller without aborting or minting for its sibling', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));
    const account = { grantId, subject };
    const aborted = new AbortController();
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const searchScope = 'kilo-api:exa.search';

    const first = utsAccessToken(dev, writeScope, { account, signal: aborted.signal });
    const second = utsAccessToken(dev, searchScope, {
      account,
      signal: new AbortController().signal,
    });
    aborted.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toStrictEqual(expect.any(String));
    expect(requests).toStrictEqual([[searchScope]]);
  });

  it('cancels a queued batch without minting when every waiter aborts', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));
    const account = { grantId, subject };
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();

    const first = utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', {
      account,
      signal: firstAbort.signal,
    });
    const second = utsAccessToken(dev, 'kilo-api:exa.search', {
      account,
      signal: secondAbort.signal,
    });
    firstAbort.abort();
    secondAbort.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(requests).toStrictEqual([]);
    expect(store.readSession).not.toHaveBeenCalled();
  });

  it('never merges concurrent token requests from different account identities', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));
    const staleGrantId = crypto.randomUUID();

    const activeToken = utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    const staleToken = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId: staleGrantId, subject },
      signal: new AbortController().signal,
    });

    await expect(staleToken).rejects.toMatchObject({ reason: 'expired' });
    await expect(activeToken).resolves.toStrictEqual(expect.any(String));
    expect(requests).toStrictEqual([['kilo-api:cloud-agent.sessions.write']]);
    expect(sessions.has('development')).toBe(true);
  });

  it('clears the cached tokens and stored session once when a batched mint expires', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const record = sessions.get('development');
    if (record === undefined) {
      throw new Error('expected an active session');
    }
    const warmRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(warmRequests, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    expect(warmRequests).toHaveLength(1);
    store.writeSession.mockClear();

    const tokenCalls: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      tokenCalls.push(request.url);
      return Promise.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const results = await Promise.allSettled([
      utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', { account, signal }),
      utsAccessToken(dev, 'kilo-api:exa.search', { account, signal }),
    ]);

    expect(tokenCalls).toHaveLength(1);
    expect(results).toMatchObject([
      { reason: { reason: 'expired' }, status: 'rejected' },
      { reason: { reason: 'expired' }, status: 'rejected' },
    ]);
    expect(store.writeSession.mock.calls).toStrictEqual([['development']]);
    expect(sessions.has('development')).toBe(false);

    sessions.set('development', record);
    const afterRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(afterRequests, grantId));
    await utsAccessToken(dev, 'kilo-api:profile.read', { account, signal });
    expect(afterRequests).toStrictEqual([['kilo-api:profile.read']]);
  });

  it('rejects every waiter without clearing the grant on a non-expiry mint failure', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json({ error: 'server_error' }, { status: 503 }))
    );
    const account = { grantId, subject };
    const { signal } = new AbortController();

    const results = await Promise.allSettled([
      utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', { account, signal }),
      utsAccessToken(dev, 'kilo-api:exa.search', { account, signal }),
    ]);

    expect(results).toMatchObject([
      { reason: { reason: 'issuer' }, status: 'rejected' },
      { reason: { reason: 'issuer' }, status: 'rejected' },
    ]);
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(sessions.has('development')).toBe(true);
  });

  it('rejects token waiters as an issuer failure when the store is unreadable at commit', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const record = sessions.get('development');
    if (record === undefined) {
      throw new Error('expected an active session');
    }
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));
    store.readSession
      .mockResolvedValueOnce(record)
      .mockRejectedValueOnce(new Error('indexedDB unavailable'));
    const account = { grantId, subject };
    const { signal } = new AbortController();

    const results = await Promise.allSettled([
      utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', { account, signal }),
      utsAccessToken(dev, 'kilo-api:exa.search', { account, signal }),
    ]);

    expect(requests).toStrictEqual([
      ['kilo-api:cloud-agent.sessions.write', 'kilo-api:exa.search'],
    ]);
    expect(results).toMatchObject([
      { reason: { reason: 'issuer' }, status: 'rejected' },
      { reason: { reason: 'issuer' }, status: 'rejected' },
    ]);
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(sessions.get('development')).toStrictEqual(record);
  });

  it('releases the lock before minting so independent scope batches run in parallel', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const searchScope = 'kilo-api:exa.search';
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const firstArrived = Promise.withResolvers<void>();
    const secondArrived = Promise.withResolvers<void>();
    const bodyByScope = new Map<string, URLSearchParams>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      const only = (body.get('scope') ?? '').split(' ').find(part => part !== '');
      if (only === writeScope) {
        bodyByScope.set(writeScope, body);
        firstArrived.resolve();
        return first.promise;
      }
      bodyByScope.set(searchScope, body);
      secondArrived.resolve();
      return second.promise;
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const writeToken = utsAccessToken(dev, writeScope, { account, signal });
    await firstArrived.promise;
    const searchToken = utsAccessToken(dev, searchScope, { account, signal });
    await secondArrived.promise;
    first.resolve(scopedTokenResponse([writeScope], grantId));
    second.resolve(scopedTokenResponse([searchScope], grantId));
    const [write, search] = await Promise.all([writeToken, searchToken]);
    expect(write).not.toBe(search);
    expect(bodyByScope.get(writeScope)?.get('scope')).toBe(writeScope);
    expect(bodyByScope.get(searchScope)?.get('scope')).toBe(searchScope);
  });

  it('serves a cached token without waiting behind an in-flight uncached mint', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const warmRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(warmRequests, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    const pending = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    let pendingScope = '';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      pendingScope = body.get('scope') ?? '';
      arrived.resolve();
      return pending.promise;
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const uncached = utsAccessToken(dev, 'kilo-api:exa.search', { account, signal });
    await arrived.promise;
    const cached = await utsAccessToken(dev, 'kilo-api:profile.read', { account, signal });
    expect(cached).toStrictEqual(expect.any(String));
    if (pendingScope === '') {
      throw new Error('expected an in-flight scope');
    }
    pending.resolve(scopedTokenResponse([pendingScope], grantId));
    await expect(uncached).resolves.toStrictEqual(expect.any(String));
  });

  it('serves a live cached token without reading the store or acquiring the session lock', async context => {
    setup(context);
    const grantId = '00000000-0000-4000-8000-000000000001';
    await installActiveGrant(grantId);
    const urls: string[] = [];
    vi.stubGlobal('fetch', refreshFetcher(urls, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    store.readSession.mockClear();
    installLockQueue();
    const requestSpy = vi.spyOn(navigator.locks, 'request');
    context.onTestFinished(() => {
      requestSpy.mockRestore();
    });

    const token = await utsAccessToken(dev, scope, {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });

    expect(token).toStrictEqual(expect.any(String));
    expect(store.readSession).not.toHaveBeenCalled();
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('mints an uncached scope from the verified session cache and reads the store only at commit', async context => {
    setup(context);
    installLockQueue();
    const grantId = '00000000-0000-4000-8000-000000000002';
    await installActiveGrant(grantId);
    const urls: string[] = [];
    vi.stubGlobal('fetch', refreshFetcher(urls, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    store.readSession.mockClear();
    const requests: string[][] = [];
    const uncachedScope = 'kilo-api:cloud-agent.sessions.write';
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));

    const token = await utsAccessToken(dev, uncachedScope, {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });

    expect(token).toStrictEqual(expect.any(String));
    expect(requests).toStrictEqual([[uncachedScope]]);
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
  });

  it('clears cached tokens and the verified session on a cross-document session change', async context => {
    setup(context);
    installLockQueue();
    const grantId = '00000000-0000-4000-8000-000000000003';
    await installActiveGrant(grantId);
    const urls: string[] = [];
    vi.stubGlobal('fetch', refreshFetcher(urls, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    store.readSession.mockClear();
    const delivered = Promise.withResolvers<void>();
    sessionChanges(dev.environment).addEventListener(
      'message',
      () => {
        delivered.resolve();
      },
      {
        once: true,
      }
    );
    const otherDocument = new BroadcastChannel(utsSessionStore(dev.environment));
    context.onTestFinished(() => {
      otherDocument.close();
    });
    // eslint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin.
    otherDocument.postMessage('changed');
    await delivered.promise;
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId));

    const token = await utsAccessToken(dev, scope, {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });

    expect(token).toStrictEqual(expect.any(String));
    expect(requests).toStrictEqual([[scope]]);
    expect(store.readSession).toHaveBeenCalledWith('development');
  });

  it('re-reads the stored session once the verified cache TTL expires', async context => {
    setup(context);
    installLockQueue();
    const grantId = '00000000-0000-4000-8000-000000000004';
    await installActiveGrant(grantId);
    const urls: string[] = [];
    vi.stubGlobal('fetch', refreshFetcher(urls, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    store.readSession.mockClear();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
    context.onTestFinished(() => {
      nowSpy.mockRestore();
    });

    const token = await utsAccessToken(dev, scope, {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });

    expect(token).toStrictEqual(expect.any(String));
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
  });

  it('drops the verified session cache when a suspended document becomes visible again', async context => {
    setup(context);
    installLockQueue();
    const visibility = new EventTarget();
    vi.stubGlobal('document', visibility);
    const grantId = '00000000-0000-4000-8000-000000000005';
    sessions.set('production', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const requests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(requests, grantId, 'production'));
    expectSignedIn(
      await checkUtsSession(production, new AbortController().signal),
      'synthetic@example.test'
    );
    store.readSession.mockClear();
    sessions.delete('production');
    visibility.dispatchEvent(new Event('visibilitychange'));
    vi.stubGlobal('fetch', () => Promise.reject(new Error('unexpected network')));

    await expect(
      utsAccessToken(production, scope, {
        account: { grantId, subject },
        signal: new AbortController().signal,
      })
    ).rejects.toMatchObject({ reason: 'expired' });
    expect(store.readSession.mock.calls).toStrictEqual([['production']]);
  });

  it('rejects an in-flight mint when another document removes the stored grant', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const pending = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', () => {
      arrived.resolve();
      return pending.promise;
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const inFlight = utsAccessToken(dev, writeScope, { account, signal });
    await arrived.promise;
    sessions.delete('development');
    pending.resolve(scopedTokenResponse([writeScope], grantId));
    await expect(inFlight).rejects.toMatchObject({ reason: 'expired' });

    await installActiveGrant(grantId);
    const remintRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(remintRequests, grantId));
    await utsAccessToken(dev, writeScope, { account, signal });
    expect(remintRequests).toStrictEqual([[writeScope]]);
  });

  it('does not join an in-flight mint started before a cache clear', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const oldMint = Promise.withResolvers<Response>();
    const oldArrived = Promise.withResolvers<void>();
    const writeScopes: string[][] = [];
    let writeRequests = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      const body = new URLSearchParams(await request.text());
      const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
      if (scopes.length === 1 && scopes[0] === writeScope) {
        writeScopes.push(scopes);
        writeRequests += 1;
        if (writeRequests === 1) {
          oldArrived.resolve();
          return oldMint.promise;
        }
        return scopedTokenResponse([writeScope], grantId);
      }
      return scopedTokenResponse(scopes, grantId);
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const first = utsAccessToken(dev, writeScope, { account, signal });
    await oldArrived.promise;
    expectSignedIn(
      await signInUts(dev, identity, new AbortController().signal),
      'synthetic@example.test'
    );
    const second = utsAccessToken(dev, writeScope, { account, signal });
    await vi.waitFor(() => {
      expect(writeRequests).toBe(2);
    });
    oldMint.resolve(scopedTokenResponse([writeScope], grantId));
    await expect(first).rejects.toMatchObject({ reason: 'expired' });
    await expect(second).resolves.toStrictEqual(expect.any(String));
    expect(writeScopes).toStrictEqual([[writeScope], [writeScope]]);
  });

  it('does not cache tokens from a check whose grant cache was cleared while it was in flight', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const checkToken = Promise.withResolvers<Response>();
    const checkArrived = Promise.withResolvers<void>();
    const expiringToken = Promise.withResolvers<Response>();
    const expiringArrived = Promise.withResolvers<void>();
    let tokenCalls = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      if (path !== '/token') {
        throw new Error('Unexpected request');
      }
      tokenCalls += 1;
      if (tokenCalls === 1) {
        checkArrived.resolve();
        return checkToken.promise;
      }
      if (tokenCalls === 2) {
        expiringArrived.resolve();
        return expiringToken.promise;
      }
      throw new Error('Unexpected token request');
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const checking = checkUtsSession(dev, new AbortController().signal);
    await checkArrived.promise;
    const expiring = utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', {
      account,
      signal,
    });
    await expiringArrived.promise;
    store.readSession.mockRejectedValueOnce(new Error('indexedDB unavailable'));
    expiringToken.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(expiring).rejects.toMatchObject({ reason: 'expired' });
    checkToken.resolve(tokenResponse(undefined, grantId));
    expectSignedIn(await checking, 'synthetic@example.test');

    const remintRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(remintRequests, grantId));
    await utsAccessToken(dev, scope, { account, signal });
    expect(remintRequests).toStrictEqual([[scope]]);
  });

  it('keeps a cleared grant epoch while a post-clear overwritten mint finishes before the stale mint', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const expiringScope = 'kilo-api:exa.search';
    const oldMint = Promise.withResolvers<Response>();
    const oldArrived = Promise.withResolvers<void>();
    const expiringToken = Promise.withResolvers<Response>();
    const expiringArrived = Promise.withResolvers<void>();
    let tokenCalls = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      if (path !== '/token') {
        throw new Error('Unexpected request');
      }
      tokenCalls += 1;
      if (tokenCalls === 1) {
        oldArrived.resolve();
        return oldMint.promise;
      }
      if (tokenCalls === 2) {
        expiringArrived.resolve();
        return expiringToken.promise;
      }
      if (tokenCalls === 3) {
        return Response.json({ error: 'server_error' }, { status: 500 });
      }
      throw new Error('Unexpected token request');
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const first = utsAccessToken(dev, writeScope, { account, signal });
    await oldArrived.promise;
    const expiring = utsAccessToken(dev, expiringScope, { account, signal });
    await expiringArrived.promise;
    store.readSession.mockRejectedValueOnce(new Error('indexedDB unavailable'));
    expiringToken.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(expiring).rejects.toMatchObject({ reason: 'expired' });
    const second = utsAccessToken(dev, writeScope, { account, signal });
    await expect(second).rejects.toMatchObject({ reason: 'issuer' });
    oldMint.resolve(scopedTokenResponse([writeScope], grantId));
    await expect(first).rejects.toMatchObject({ reason: 'expired' });

    const remintRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(remintRequests, grantId));
    await utsAccessToken(dev, writeScope, { account, signal });
    expect(remintRequests).toStrictEqual([[writeScope]]);
  });

  it('rejects an in-flight mint and does not repopulate the token cache after a concurrent sign-out clears it', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const record = sessions.get('development');
    if (record === undefined) {
      throw new Error('expected an active session');
    }
    const writeScope = 'kilo-api:cloud-agent.sessions.write';
    const pending = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    let pendingScope = '';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      pendingScope = body.get('scope') ?? '';
      arrived.resolve();
      return pending.promise;
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const inFlight = utsAccessToken(dev, writeScope, { account, signal });
    await arrived.promise;
    installNetwork();
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    sessions.set('development', record);
    if (pendingScope === '') {
      throw new Error('expected an in-flight scope');
    }
    pending.resolve(scopedTokenResponse([pendingScope], grantId));
    await expect(inFlight).rejects.toMatchObject({ reason: 'expired' });
    const afterRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(afterRequests, grantId));
    await utsAccessToken(dev, writeScope, { account, signal });
    expect(afterRequests).toStrictEqual([[writeScope]]);
  });

  it('stops later mint chunks and rejects every waiter when the cache epoch changes', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const pending = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    const requests: string[][] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/revoke') {
        return new Response(null, { status: 200 });
      }
      if (path === '/token') {
        const body = new URLSearchParams(await request.text());
        const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
        requests.push(scopes);
        arrived.resolve();
        return pending.promise;
      }
      throw new Error('Unexpected request');
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const tokens = EXTENSION_UTS_SCOPE_LIST.map(tokenScope =>
      utsAccessToken(dev, tokenScope, { account, signal })
    );
    await arrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    const [firstChunk] = requests;
    if (firstChunk === undefined) {
      throw new Error('expected an in-flight mint');
    }
    pending.resolve(scopedTokenResponse(firstChunk, grantId));
    const results = await Promise.allSettled(tokens);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toHaveLength(8);
    expect(results).toMatchObject(
      EXTENSION_UTS_SCOPE_LIST.map(() => ({
        reason: { reason: 'expired' },
        status: 'rejected',
      }))
    );
  });

  it('clears only the expired grant cache when the store read fails during expiry', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const oldRecord = sessions.get('development');
    if (oldRecord === undefined) {
      throw new Error('expected an active session');
    }
    const warmRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(warmRequests, grantId));
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );

    const newerGrant = crypto.randomUUID();
    const newer = {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    sessions.set('development', newer);
    const newerScope = 'kilo-api:exa.search';
    const newerRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(newerRequests, newerGrant));
    const newerAccount = { grantId: newerGrant, subject };
    const newerToken = await utsAccessToken(dev, newerScope, {
      account: newerAccount,
      signal: new AbortController().signal,
    });
    expect(newerRequests).toStrictEqual([[newerScope]]);

    sessions.set('development', oldRecord);
    store.readSession
      .mockResolvedValueOnce(oldRecord)
      .mockRejectedValueOnce(new Error('indexedDB unavailable'));
    const failureRequests: string[][] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = new URLSearchParams(await request.text());
      failureRequests.push((body.get('scope') ?? '').split(' ').filter(Boolean));
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    await expect(
      utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', { account, signal })
    ).rejects.toMatchObject({ reason: 'expired' });
    expect(failureRequests).toStrictEqual([['kilo-api:cloud-agent.sessions.write']]);
    expect(sessions.get('development')).toStrictEqual(oldRecord);

    const remintRequests: string[][] = [];
    vi.stubGlobal('fetch', scopedTokenFetcher(remintRequests, grantId));
    await utsAccessToken(dev, scope, { account, signal });
    expect(remintRequests).toStrictEqual([[scope]]);

    sessions.set('development', newer);
    vi.stubGlobal('fetch', () => {
      throw new Error('the newer grant cache should survive');
    });
    await expect(utsAccessToken(dev, newerScope, { account: newerAccount, signal })).resolves.toBe(
      newerToken
    );
  });

  it('does not clear a newer grant when an in-flight mint expires', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const pending = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', () => {
      arrived.resolve();
      return pending.promise;
    });
    const account = { grantId, subject };
    const { signal } = new AbortController();
    const inFlight = utsAccessToken(dev, 'kilo-api:cloud-agent.sessions.write', {
      account,
      signal,
    });
    await arrived.promise;
    const newerGrant = crypto.randomUUID();
    const newer = {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    sessions.set('development', newer);
    pending.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(inFlight).rejects.toMatchObject({ reason: 'expired' });
    expect(sessions.get('development')).toStrictEqual(newer);
    expect(store.writeSession).not.toHaveBeenCalled();
  });
});

describe('session operation lock scope', () => {
  async function installActiveGrant(grantId: string): Promise<void> {
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
  }

  const flushLocks = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  it('overlaps read-only session reads instead of serializing them behind each other', async context => {
    setup(context);
    installLockQueue();
    const reads: PromiseWithResolvers<Awaited<ReturnType<typeof readSession>>>[] = [];
    store.readSession.mockImplementation(() => {
      const read = Promise.withResolvers<Awaited<ReturnType<typeof readSession>>>();
      reads.push(read);
      return read.promise;
    });
    const account = { grantId: crypto.randomUUID(), subject };
    const token = utsAccessToken(dev, scope, {
      account,
      signal: new AbortController().signal,
    });
    await flushLocks();
    expect(reads).toHaveLength(1);
    const check = checkUtsSession(dev, new AbortController().signal);
    await flushLocks();
    expect(reads).toHaveLength(2);
    reads[0]?.resolve(void 0);
    reads[1]?.resolve(void 0);
    await expect(token).rejects.toMatchObject({ reason: 'expired' });
    await expect(check).resolves.toStrictEqual({ kind: 'signedOut' });
  });

  it('sends one revocation when two sign-outs race for the same session', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const revokeStarted = Promise.withResolvers<void>();
    const revokeResponse = Promise.withResolvers<Response>();
    const revocations: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname !== '/revoke') {
        throw new Error('Unexpected request');
      }
      revocations.push(String(new URLSearchParams(await request.text()).get('token')));
      revokeStarted.resolve();
      return revokeResponse.promise;
    });

    const first = signOutUts(dev, grantId);
    await revokeStarted.promise;
    const second = signOutUts(dev, grantId);
    await flushLocks();
    expect(revocations).toStrictEqual([canonical]);
    revokeResponse.resolve(new Response(null, { status: 200 }));
    await expect(first).resolves.toStrictEqual({ kind: 'signedOut' });
    await expect(second).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(revocations).toStrictEqual([canonical]);
    expect(sessions.has('development')).toBe(false);
  });

  it('keeps an exclusive session transition waiting for active shared readers', async context => {
    setup(context);
    installLockQueue();
    const reads: PromiseWithResolvers<Awaited<ReturnType<typeof readSession>>>[] = [];
    store.readSession.mockImplementation(() => {
      const read = Promise.withResolvers<Awaited<ReturnType<typeof readSession>>>();
      reads.push(read);
      return read.promise;
    });
    const firstReader = checkUtsSession(dev, new AbortController().signal);
    await flushLocks();
    expect(reads).toHaveLength(1);
    const signOut = signOutUts(dev, null);
    const secondReader = checkUtsSession(dev, new AbortController().signal);
    await flushLocks();
    expect(reads).toHaveLength(1);
    reads[0]?.resolve(void 0);
    await expect(firstReader).resolves.toStrictEqual({ kind: 'signedOut' });
    await flushLocks();
    expect(reads).toHaveLength(2);
    await flushLocks();
    expect(reads).toHaveLength(2);
    reads[1]?.resolve(void 0);
    await expect(signOut).resolves.toStrictEqual({ kind: 'signedOut' });
    await flushLocks();
    expect(reads).toHaveLength(3);
    reads[2]?.resolve(void 0);
    await expect(secondReader).resolves.toStrictEqual({ kind: 'signedOut' });
  });

  it('serializes callback-only lock requests', async context => {
    setup(context);
    installLockQueue();
    const firstStarted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = navigator.locks.request('test-session-lock', async () => {
      order.push('first');
      firstStarted.resolve();
      await gate.promise;
      order.push('first-done');
    });
    const second = navigator.locks.request('test-session-lock', () => {
      order.push('second');
      return Promise.resolve();
    });
    await firstStarted.promise;
    await Promise.resolve();
    expect(order).toStrictEqual(['first']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toStrictEqual(['first', 'first-done', 'second']);
  });

  it('returns signed out when the stored grant is removed while a check is in flight', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const token = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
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
      if (path === '/api/profile') {
        return Promise.resolve(
          Response.json({ user: { email: 'synthetic@example.test', id: subject } })
        );
      }
      throw new Error('Unexpected request');
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    token.resolve(scopedTokenResponse([...UTS_CHECK_IN_SCOPES], grantId));
    await expect(checking).resolves.toStrictEqual({ kind: 'signedOut' });
  });

  it('returns the replacement grant when a check request fails after the stored grant changed', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const newerGrant = crypto.randomUUID();
    const failed = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    const requests: string[][] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      const body = new URLSearchParams(await request.text());
      const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
      requests.push(scopes);
      if (requests.length === 1) {
        arrived.resolve();
        return failed.promise;
      }
      return scopedTokenResponse(scopes, newerGrant);
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    const newer = {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    sessions.set('development', newer);
    failed.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(checking).resolves.toMatchObject({ grantId: newerGrant, kind: 'signedIn' });
    expect(requests).toHaveLength(2);
    expect(sessions.get('development')).toStrictEqual(newer);
  });

  it('returns the replacement grant when the stored grant changes while a check is in flight', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const firstToken = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<void>();
    const newerGrant = crypto.randomUUID();
    let tokenRequests = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/token') {
        tokenRequests += 1;
        if (tokenRequests === 1) {
          arrived.resolve();
          return firstToken.promise;
        }
        return Promise.resolve(scopedTokenResponse([...UTS_CHECK_IN_SCOPES], newerGrant));
      }
      if (path === '/api/profile') {
        return Promise.resolve(
          Response.json({ user: { email: 'synthetic@example.test', id: subject } })
        );
      }
      throw new Error('Unexpected request');
    });
    const checking = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    const newer = {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    sessions.set('development', newer);
    firstToken.resolve(scopedTokenResponse([...UTS_CHECK_IN_SCOPES], grantId));
    await expect(checking).resolves.toMatchObject({ grantId: newerGrant, kind: 'signedIn' });
    expect(tokenRequests).toBe(2);
  });

  it('answers a session check while interactive sign-in waits for OAuth', async context => {
    setup(context);
    installLockQueue();
    const network = installNetwork();
    const authStarted = Promise.withResolvers<void>();
    const authorizeResult = Promise.withResolvers<string>();
    let authUrl = '';
    const deferredIdentity = {
      getRedirectURL: () => redirect,
      launchWebAuthFlow: ({ url }: { url: string }): Promise<string> => {
        authUrl = url;
        authStarted.resolve();
        return authorizeResult.promise;
      },
    };
    const signingIn = signInUts(dev, deferredIdentity, new AbortController().signal);
    await authStarted.promise;
    await expect(checkUtsSession(dev, new AbortController().signal)).resolves.toStrictEqual({
      kind: 'signedOut',
    });
    const callback = new URL(redirect);
    callback.searchParams.set('code', 'A'.repeat(43));
    callback.searchParams.set('iss', issuer);
    callback.searchParams.set('state', String(new URL(authUrl).searchParams.get('state')));
    authorizeResult.resolve(callback.href);
    await network.arrived;
    network.respond(tokenResponse(canonical));
    await expect(signingIn).resolves.toMatchObject({ kind: 'signedIn' });
  });

  it('keeps a grant that landed during OAuth and revokes the losing grant', async context => {
    setup(context);
    installLockQueue();
    const authStarted = Promise.withResolvers<void>();
    const authorizeResult = Promise.withResolvers<string>();
    let authUrl = '';
    const deferredIdentity = {
      getRedirectURL: () => redirect,
      launchWebAuthFlow: ({ url }: { url: string }): Promise<string> => {
        authUrl = url;
        authStarted.resolve();
        return authorizeResult.promise;
      },
    };
    const losingGrant = crypto.randomUUID();
    const winnerGrant = crypto.randomUUID();
    const winner = {
      account: { grantId: winnerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    const revocations: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === '/token') {
        const body = new URLSearchParams(await request.text());
        if (body.get('grant_type') === 'authorization_code') {
          return tokenResponse(canonical, losingGrant);
        }
        return tokenResponse(undefined, winnerGrant);
      }
      if (url.pathname === '/revoke') {
        const body = new URLSearchParams(await request.text());
        revocations.push(String(body.get('token')));
        return new Response(null, { status: 200 });
      }
      if (url.pathname === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      throw new Error('Unexpected request');
    });
    const signingIn = signInUts(dev, deferredIdentity, new AbortController().signal);
    await authStarted.promise;
    sessions.set('development', winner);
    const callback = new URL(redirect);
    callback.searchParams.set('code', 'A'.repeat(43));
    callback.searchParams.set('iss', issuer);
    callback.searchParams.set('state', String(new URL(authUrl).searchParams.get('state')));
    authorizeResult.resolve(callback.href);
    await expect(signingIn).resolves.toMatchObject({ grantId: winnerGrant, kind: 'signedIn' });
    expect(sessions.get('development')).toStrictEqual(winner);
    expect(revocations).toStrictEqual([canonical]);
  });

  it('returns a replacement grant when the post-commit profile read fails after the grant changed', async context => {
    setup(context);
    installLockQueue();
    const signedGrant = crypto.randomUUID();
    const winnerGrant = crypto.randomUUID();
    const winner = {
      account: { grantId: winnerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    const profileArrived = Promise.withResolvers<void>();
    const profileResponse = Promise.withResolvers<Response>();
    let profileCalls = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === '/token') {
        const body = new URLSearchParams(await request.text());
        return body.get('grant_type') === 'authorization_code'
          ? tokenResponse(canonical, signedGrant)
          : tokenResponse(undefined, winnerGrant);
      }
      if (path === '/api/profile') {
        profileCalls += 1;
        if (profileCalls === 1) {
          profileArrived.resolve();
          return profileResponse.promise;
        }
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      throw new Error('Unexpected request');
    });
    const signingIn = signInUts(dev, identity, new AbortController().signal);
    await profileArrived.promise;
    sessions.set('development', winner);
    profileResponse.resolve(new Response(null, { status: 503 }));
    await expect(signingIn).resolves.toMatchObject({ grantId: winnerGrant, kind: 'signedIn' });
    expect(profileCalls).toBe(2);
    expect(sessions.get('development')).toStrictEqual(winner);
  });

  it('does not delete a grant that replaced the revoking record during revocation', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const revokeResponse = Promise.withResolvers<Response>();
    const revokeArrived = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', () => {
      revokeArrived.resolve();
      return revokeResponse.promise;
    });
    const signingOut = signOutUts(dev, grantId);
    await revokeArrived.promise;
    const newerGrant = crypto.randomUUID();
    const newer = {
      account: { grantId: newerGrant, subject },
      keys: await generateDeviceKey(),
      kind: 'active' as const,
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    };
    sessions.set('development', newer);
    revokeResponse.resolve(new Response(null, { status: 200 }));
    await expect(signingOut).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(sessions.get('development')).toStrictEqual(newer);
  });
});

const sessionJwkSchema = z.object({
  crv: z.string(),
  kty: z.string(),
  // eslint-disable-next-line id-length -- RFC 7518 JWK member.
  x: z.string(),
  // eslint-disable-next-line id-length -- RFC 7518 JWK member.
  y: z.string(),
});

const sessionProofHeaderSchema = z.object({
  alg: z.string(),
  jwk: sessionJwkSchema,
  typ: z.string(),
});

const sessionProofClaimsSchema = z.object({
  ath: z.string().optional(),
  htm: z.string(),
  htu: z.string(),
  iat: z.number().int(),
  jti: z.string(),
});

async function sessionSha256Base64Url(text: string): Promise<string> {
  const value = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return encodeBase64Url(new Uint8Array(value));
}

async function sessionJktOfJwk(jwk: z.infer<typeof sessionJwkSchema>): Promise<string> {
  return sessionSha256Base64Url(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
}

async function sessionJktOfKeys(keys: CryptoKeyPair): Promise<string> {
  return sessionJktOfJwk(
    sessionJwkSchema.parse(await crypto.subtle.exportKey('jwk', keys.publicKey))
  );
}

function sessionDpopAccessToken(tokenScope: string, sid: string, jkt: string): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: tokenScope.slice(0, tokenScope.indexOf(':')),
    client_id: 'kilo-extension',
    cnf: { jkt },
    env: 'development',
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

function sessionDpopTokenResponse(jkt: string, sid: string, refreshToken?: string): Response {
  const issued = UTS_CHECK_IN_SCOPES.map(tokenScope => ({
    access_token: sessionDpopAccessToken(tokenScope, sid, jkt),
    audience: tokenScope.slice(0, tokenScope.indexOf(':')),
    expires_in: 600,
    scope: tokenScope,
    token_type: 'DPoP' as const,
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
    token_type: 'DPoP',
    ...(refreshToken === undefined
      ? {}
      : { refresh_token: refreshToken, refresh_token_expires_in: 3600 }),
  });
}

async function verifySessionProof(keys: CryptoKeyPair, proof: string) {
  const [encodedHeader = '', encodedClaims = '', encodedSig = ''] = proof.split('.');
  const header = sessionProofHeaderSchema.parse(
    JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)))
  );
  const claims = sessionProofClaimsSchema.parse(
    JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedClaims)))
  );
  const hash = header.alg === 'ES384' ? 'SHA-384' : 'SHA-256';
  const verified = await crypto.subtle.verify(
    { hash, name: 'ECDSA' },
    keys.publicKey,
    decodeBase64Url(encodedSig),
    new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
  );
  return { claims, header, verified };
}

describe('rfc 9449 dpop profile presentation', () => {
  it('signs the profile request with the device key after signing in with a DPoP token', async context => {
    setup(context);
    const requests: { authorization: string | null; dpop: string | null; url: string }[] = [];
    const grantId = crypto.randomUUID();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      const dpop = request.headers.get('DPoP');
      const authorization = request.headers.get('Authorization');
      requests.push({ authorization, dpop, url: request.url });
      if (path === '/token') {
        const [encodedHeader = ''] = (dpop ?? '').split('.');
        const header = sessionProofHeaderSchema.parse(
          JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)))
        );
        return sessionDpopTokenResponse(await sessionJktOfJwk(header.jwk), grantId, canonical);
      }
      if (path === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      throw new Error('Unexpected request');
    });

    await expect(signInUts(dev, identity, new AbortController().signal)).resolves.toMatchObject({
      email: 'synthetic@example.test',
      kind: 'signedIn',
    });
    const stored = sessions.get('development');
    const keys = stored?.kind === 'active' ? stored.keys : undefined;
    expect(keys).toBeDefined();
    if (keys === undefined) {
      throw new Error('expected the signed-in session to keep its device key');
    }
    const profileRequest = requests.find(
      request => request.url === `${dev.apiBaseUrl}/api/profile`
    );
    expect(profileRequest?.authorization).toMatch(/^DPoP /u);
    expect(profileRequest?.dpop).not.toBeNull();
    const token = String(profileRequest?.authorization).slice('DPoP '.length);
    const { claims, header, verified } = await verifySessionProof(keys, profileRequest?.dpop ?? '');
    expect(header.typ).toBe('dpop+jwt');
    expect(header.alg).toBe('ES384');
    expect(verified).toBe(true);
    expect(claims.htm).toBe('GET');
    expect(claims.htu).toBe(`${dev.apiBaseUrl}/api/profile`);
    expect(claims.ath).toBe(await sessionSha256Base64Url(token));
  });

  it('signs the profile request with the stored session key when checking a DPoP grant', async context => {
    setup(context);
    const grantId = crypto.randomUUID();
    const keys = await generateDeviceKey();
    const jkt = await sessionJktOfKeys(keys);
    sessions.set('development', {
      account: { grantId, subject },
      keys,
      kind: 'active',
      refreshToken: canonical,
    });
    const requests: { authorization: string | null; dpop: string | null; url: string }[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      requests.push({
        authorization: request.headers.get('Authorization'),
        dpop: request.headers.get('DPoP'),
        url: request.url,
      });
      if (path === '/token') {
        return Promise.resolve(sessionDpopTokenResponse(jkt, grantId));
      }
      if (path === '/api/profile') {
        return Promise.resolve(
          Response.json({ user: { email: 'synthetic@example.test', id: subject } })
        );
      }
      return Promise.reject(new Error('Unexpected request'));
    });

    await expect(checkUtsSession(dev, new AbortController().signal)).resolves.toMatchObject({
      email: 'synthetic@example.test',
      kind: 'signedIn',
    });
    const profileRequest = requests.find(
      request => request.url === `${dev.apiBaseUrl}/api/profile`
    );
    expect(profileRequest?.authorization).toMatch(/^DPoP /u);
    expect(profileRequest?.dpop).not.toBeNull();
    const token = String(profileRequest?.authorization).slice('DPoP '.length);
    const { claims, header, verified } = await verifySessionProof(keys, profileRequest?.dpop ?? '');
    expect(header.typ).toBe('dpop+jwt');
    expect(header.alg).toBe('ES384');
    expect(verified).toBe(true);
    expect(claims.htm).toBe('GET');
    expect(claims.htu).toBe(`${dev.apiBaseUrl}/api/profile`);
    expect(claims.ath).toBe(await sessionSha256Base64Url(token));
  });
});

/* eslint-disable max-lines, vitest/max-expects, vitest/no-conditional-in-test, promise/avoid-new, promise/always-return, promise/no-multiple-resolved, promise/prefer-await-to-then, typescript/prefer-promise-reject-errors -- one suite covers the extension session's commit, refresh and batched per-scope token supply; the fake lock queue needs raw promises */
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

interface LockRequestOptions {
  readonly mode?: 'exclusive' | 'shared';
  readonly signal?: AbortSignal;
}

function lockRequest(
  _name: string,
  input: LockRequestOptions | (() => Promise<unknown>),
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
  readonly mode: 'exclusive' | 'shared';
  readonly reject: (reason: AbortSignal['reason']) => void;
  readonly resolve: (value: unknown) => void;
  readonly signal: AbortSignal;
  readonly work: () => Promise<unknown>;
}

interface LockQueueTracker {
  isLocked(): boolean;
  readonly modes: ('exclusive' | 'shared')[];
}

function installLockQueue(): LockQueueTracker {
  const queues = new Map<string, LockEntry[]>();
  const exclusive = new Set<string>();
  const shared = new Map<string, number>();
  const scheduled = new Set<string>();
  const locks = { isLocked: () => false, modes: [] as ('exclusive' | 'shared')[] };

  const hasActive = (name: string): boolean => exclusive.has(name) || (shared.get(name) ?? 0) > 0;

  const startEntry = (name: string, entry: LockEntry): void => {
    entry.cleanup();
    if (entry.mode === 'exclusive') {
      exclusive.add(name);
    } else {
      shared.set(name, (shared.get(name) ?? 0) + 1);
    }
    const release = (): void => {
      if (entry.mode === 'exclusive') {
        exclusive.delete(name);
      } else {
        shared.set(name, (shared.get(name) ?? 1) - 1);
      }
    };
    let result: Promise<unknown> = Promise.resolve();
    try {
      result = Promise.resolve(entry.work());
    } catch (error) {
      release();
      entry.reject(error);
      flush(name);
      return;
    }
    void (async () => {
      try {
        const value = await result;
        release();
        entry.resolve(value);
      } catch (error) {
        release();
        entry.reject(error);
      }
      flush(name);
    })();
  };

  const flushNow = (name: string): void => {
    const queue = queues.get(name);
    if (queue === undefined || queue.length === 0) {
      queues.delete(name);
      return;
    }
    while (queue.length > 0) {
      const [head] = queue;
      if (head === undefined) {
        break;
      }
      if (head.mode === 'exclusive') {
        if (hasActive(name)) {
          return;
        }
        queue.shift();
        if (head.signal.aborted) {
          head.reject(head.signal.reason);
          // eslint-disable-next-line no-continue -- next queued lock holder.
          continue;
        }
        startEntry(name, head);
        return;
      }
      if (exclusive.has(name)) {
        return;
      }
      queue.shift();
      if (head.signal.aborted) {
        head.reject(head.signal.reason);
        // eslint-disable-next-line no-continue -- next queued lock holder.
        continue;
      }
      startEntry(name, head);
    }
    queues.delete(name);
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
    input: LockRequestOptions | (() => Promise<unknown>),
    work?: () => Promise<unknown>
  ): Promise<unknown> => {
    if (typeof input === 'function') {
      return input();
    }
    if (work === undefined) {
      throw new Error('Expected a lock function');
    }
    const { signal } = input;
    const mode = input.mode ?? 'exclusive';
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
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
        entry.reject(signal?.reason);
        flush(name);
      }
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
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
        signal: signal ?? new AbortController().signal,
        work,
      };
      locks.modes.push(mode);
      signal?.addEventListener('abort', onAbort, { once: true });
      const queue = queues.get(name) ?? [];
      queue.push(entry);
      queues.set(name, queue);
      flush(name);
    });
  };
  locks.isLocked = () =>
    hasActive('kilo-uts-account-development') || hasActive('kilo-uts-account-production');
  vi.stubGlobal('navigator', { locks: { request } });
  return locks;
}

async function withDeadline<TValue>(promise: Promise<TValue>, message: string): Promise<TValue> {
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, 2000);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function scopedTokenFetcher(requests: string[][], grantId: string): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    switch (new URL(request.url).pathname) {
      case '/token': {
        const body = new URLSearchParams(await request.text());
        const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
        requests.push(scopes);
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

  it('clears an expired stored grant on sign-in without re-entering the session lock', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    );
    await expect(
      withDeadline(
        signInUts(dev, identity, new AbortController().signal),
        'signInUts deadlocked on the session lock'
      )
    ).resolves.toStrictEqual({ kind: 'signedOut', reason: 'expired' });
    expect(sessions.has('development')).toBe(false);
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

  it('resolves signed-out when sign-out completes while the profile read is in flight', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    sessions.set('development', {
      account: { grantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    const profileArrived = Promise.withResolvers<void>();
    const profileGate = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === '/revoke') {
        return new Response(null, { status: 200 });
      }
      if (pathname === '/api/profile') {
        profileArrived.resolve();
        await profileGate.promise;
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      return tokenResponse(undefined, grantId);
    });

    const checking = checkUtsSession(dev, new AbortController().signal);
    await profileArrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    profileGate.resolve();
    await expect(checking).resolves.toStrictEqual({ kind: 'signedOut', reason: 'expired' });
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

  it('coalesces concurrent token requests into one locked read and one deduplicated mint', async context => {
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
    expect(store.readSession.mock.calls).toStrictEqual([['development']]);
    expect(requests).toStrictEqual([[writeScope, searchScope]]);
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
    expect(requests.map(scopes => scopes.length)).toStrictEqual([8, 1]);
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

  it('releases the shared read lock before token and profile network I/O', async context => {
    setup(context);
    const locks = installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const requests: string[][] = [];
    const delegate = scopedTokenFetcher(requests, grantId);
    const heldDuringNetwork: boolean[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      heldDuringNetwork.push(locks.isLocked());
      return delegate(input, init);
    });

    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    expect(locks.modes).toStrictEqual(['shared']);
    expect(heldDuringNetwork).toStrictEqual([false, false]);

    locks.modes.length = 0;
    heldDuringNetwork.length = 0;
    await expect(
      utsAccessToken(dev, 'kilo-api:exa.search', {
        account: { grantId, subject },
        signal: new AbortController().signal,
      })
    ).resolves.toStrictEqual(expect.any(String));
    expect(locks.modes).toStrictEqual(['shared']);
    expect(heldDuringNetwork).toStrictEqual([false]);
  });

  it('runs concurrent session checks and cached-token resolution in parallel while a mint is in flight', async context => {
    setup(context);
    const locks = installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let tokenCalls = 0;
    const heldDuringNetwork: boolean[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      heldDuringNetwork.push(locks.isLocked());
      if (new URL(request.url).pathname === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      tokenCalls += 1;
      if (tokenCalls === 2) {
        arrived.resolve();
      }
      await gate.promise;
      return tokenResponse(undefined, grantId);
    });

    const first = checkUtsSession(dev, new AbortController().signal);
    const second = checkUtsSession(dev, new AbortController().signal);
    await vi.waitFor(() => {
      expect(tokenCalls).toBe(2);
    });
    expect(locks.modes.every(mode => mode === 'shared')).toBe(true);
    gate.resolve();
    expectSignedIn(await first, 'synthetic@example.test');
    expectSignedIn(await second, 'synthetic@example.test');
    expect(heldDuringNetwork).toStrictEqual([false, false, false, false]);

    const cachedBefore = tokenCalls;
    const mintGate = Promise.withResolvers<void>();
    const mintArrived = Promise.withResolvers<void>();
    const secondFetch = scopedTokenFetcher([], grantId);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      heldDuringNetwork.push(locks.isLocked());
      mintArrived.resolve();
      await mintGate.promise;
      return secondFetch(input, init);
    });
    const pending = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    await mintArrived.promise;
    const cached = await utsAccessToken(dev, 'kilo-api:profile.read', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    expect(cached).toStrictEqual(expect.any(String));
    expect(tokenCalls).toBe(cachedBefore);
    expect(locks.isLocked()).toBe(false);
    mintGate.resolve();
    await expect(pending).resolves.toStrictEqual(expect.any(String));
    expect(heldDuringNetwork.every(held => !held)).toBe(true);
  });

  it('keeps a replacement grant and its cached tokens when an older refresh expires', async context => {
    setup(context);
    installLockQueue();
    const oldGrantId = crypto.randomUUID();
    const newGrantId = crypto.randomUUID();
    await installActiveGrant(oldGrantId);
    const oldGate = Promise.withResolvers<Response>();
    const oldArrived = Promise.withResolvers<void>();
    const tokenRequests: string[][] = [];
    let tokenCalls = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      if (pathname === '/revoke') {
        return new Response(null, { status: 200 });
      }
      tokenCalls += 1;
      if (tokenCalls === 1) {
        oldArrived.resolve();
        return oldGate.promise;
      }
      const body = new URLSearchParams(await request.text());
      const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
      tokenRequests.push(scopes);
      const issued = scopes.map(tokenScope => ({
        access_token: accessToken('development', newGrantId, tokenScope),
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
    });

    const staleToken = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId: oldGrantId, subject },
      signal: new AbortController().signal,
    });
    await oldArrived.promise;
    sessions.set('development', {
      account: { grantId: newGrantId, subject },
      keys: await generateDeviceKey(),
      kind: 'active',
      refreshToken: canonical,
    });
    expectSignedIn(
      await checkUtsSession(dev, new AbortController().signal),
      'synthetic@example.test'
    );
    expect(tokenCalls).toBe(2);

    oldGate.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(staleToken).rejects.toMatchObject({ reason: 'expired' });
    expect(sessions.get('development')).toMatchObject({
      account: { grantId: newGrantId, subject },
      kind: 'active',
    });
    const cached = await utsAccessToken(dev, 'kilo-api:profile.read', {
      account: { grantId: newGrantId, subject },
      signal: new AbortController().signal,
    });
    expect(cached).toStrictEqual(expect.any(String));
    expect(tokenCalls).toBe(2);
    expect(tokenRequests).toHaveLength(1);
  });

  it('does not expire an active grant when a concurrent sign-in rechecks it', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let tokenCalls = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      tokenCalls += 1;
      if (tokenCalls === 1) {
        arrived.resolve();
        await gate.promise;
      }
      return tokenResponse(undefined, grantId);
    });

    const check = checkUtsSession(dev, new AbortController().signal);
    await arrived.promise;
    expectSignedIn(
      await signInUts(dev, identity, new AbortController().signal),
      'synthetic@example.test'
    );
    gate.resolve();
    expectSignedIn(await check, 'synthetic@example.test');
    expect(sessions.get('development')).toMatchObject({
      account: { grantId, subject },
      kind: 'active',
    });
    expect(tokenCalls).toBe(2);
  });

  it('keeps an active grant when a stale sign-out names another grant during a refresh', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    const delegate = scopedTokenFetcher([], grantId);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      arrived.resolve();
      await gate.promise;
      return delegate(input, init);
    });

    const pending = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    await arrived.promise;
    await expect(signOutUts(dev, crypto.randomUUID())).resolves.toStrictEqual({
      kind: 'signedOut',
    });
    gate.resolve();
    await expect(pending).resolves.toStrictEqual(expect.any(String));
    expect(sessions.get('development')).toMatchObject({
      account: { grantId, subject },
      kind: 'active',
    });
  });

  it('drops a failed batch claim so a later token request starts a new batch', async context => {
    setup(context);
    let failNextLock = true;
    vi.stubGlobal('navigator', {
      locks: {
        request: (
          name: string,
          input: LockRequestOptions | (() => Promise<unknown>),
          work?: () => Promise<unknown>
        ) => {
          if (failNextLock) {
            failNextLock = false;
            return Promise.reject(new Error('lock unavailable'));
          }
          return lockRequest(name, input, work);
        },
      },
    });
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    vi.stubGlobal('fetch', scopedTokenFetcher([], grantId));
    const account = { grantId, subject };

    await expect(
      utsAccessToken(dev, 'kilo-api:exa.search', {
        account,
        signal: new AbortController().signal,
      })
    ).rejects.toThrow('lock unavailable');
    await expect(
      withDeadline(
        utsAccessToken(dev, 'kilo-api:exa.search', {
          account,
          signal: new AbortController().signal,
        }),
        'token request attached to a failed batch'
      )
    ).resolves.toStrictEqual(expect.any(String));
  });

  it('does not repopulate cached tokens from a mint that finishes after sign-out', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let tokenCalls = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === '/revoke') {
        return new Response(null, { status: 200 });
      }
      tokenCalls += 1;
      if (tokenCalls === 1) {
        arrived.resolve();
        await gate.promise;
      }
      const body = new URLSearchParams(await request.text());
      const scopes = (body.get('scope') ?? '').split(' ').filter(Boolean);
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
    });

    const pending = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    await arrived.promise;
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ reason: 'expired' });

    await installActiveGrant(grantId);
    await expect(
      utsAccessToken(dev, 'kilo-api:exa.search', {
        account: { grantId, subject },
        signal: new AbortController().signal,
      })
    ).resolves.toStrictEqual(expect.any(String));
    expect(tokenCalls).toBe(2);
  });

  it('rejects an in-flight mint when sign-out finds the session already removed', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    const delegate = scopedTokenFetcher([], grantId);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).pathname === '/revoke') {
        return new Response(null, { status: 200 });
      }
      arrived.resolve();
      await gate.promise;
      return delegate(input, init);
    });

    const pending = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    await arrived.promise;
    // Another extension context already removed the session from the shared store.
    sessions.delete('development');
    await expect(signOutUts(dev, grantId)).resolves.toStrictEqual({ kind: 'signedOut' });
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    expect(sessions.has('development')).toBe(false);
  });

  it('invalidates cached tokens when expired cleanup finds the session already removed', async context => {
    setup(context);
    installLockQueue();
    const grantId = crypto.randomUUID();
    await installActiveGrant(grantId);
    const checkArrived = Promise.withResolvers<void>();
    const checkGate = Promise.withResolvers<void>();
    const batchArrived = Promise.withResolvers<void>();
    const batchResponse = Promise.withResolvers<Response>();
    let tokenCalls = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === '/api/profile') {
        return Response.json({ user: { email: 'synthetic@example.test', id: subject } });
      }
      tokenCalls += 1;
      if (tokenCalls === 1) {
        checkArrived.resolve();
        await checkGate.promise;
        return tokenResponse(undefined, grantId);
      }
      batchArrived.resolve();
      return batchResponse.promise;
    });

    const checking = checkUtsSession(dev, new AbortController().signal);
    await checkArrived.promise;
    const pending = utsAccessToken(dev, 'kilo-api:exa.search', {
      account: { grantId, subject },
      signal: new AbortController().signal,
    });
    await batchArrived.promise;
    sessions.delete('development');
    batchResponse.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    checkGate.resolve();
    await expect(checking).resolves.toStrictEqual({ kind: 'signedOut', reason: 'expired' });
  });
});

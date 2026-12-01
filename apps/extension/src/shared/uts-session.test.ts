import { UTS_REFRESH_TOKEN_PREFIX, encodeBase64Url } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { signInUts, signOutUts } from './uts-session';
import type { readSession, writeSession } from './uts-session-store';

const store = vi.hoisted(() => ({
  readSession: vi.fn<typeof readSession>(),
  writeSession: vi.fn<typeof writeSession>(),
}));
vi.mock(import('./uts-session-store'), async original => ({ ...(await original()), ...store }));

const issuer = 'http://localhost:8800';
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

function tokenResponse(refreshToken: string): Response {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: 'kilo-api',
    client_id: 'kilo-extension',
    env: 'development',
    exp: now + 600,
    iat: now,
    iss: issuer,
    jti: crypto.randomUUID(),
    scope,
    sid: crypto.randomUUID(),
    sub: subject,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const token = {
    access_token: `header.${payload}.signature`,
    expires_in: 600,
    scope,
    token_type: 'Bearer',
  };
  return Response.json({
    ...token,
    issued_tokens: [{ ...token, audience: 'kilo-api' }],
    refresh_token: refreshToken,
    refresh_token_expires_in: 3600,
  });
}

function installNetwork(revokeStatus = 200) {
  const arrived = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const revocations: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    switch (new URL(request.url).pathname) {
      case '/token': {
        arrived.resolve();
        return response.promise;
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
  return { arrived: arrived.promise, respond: response.resolve, revocations };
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

function setup(context: TestContext): void {
  vi.resetAllMocks();
  const empty: Parameters<typeof writeSession>[0] = undefined;
  store.readSession.mockResolvedValue(empty);
  store.writeSession.mockImplementation(record => {
    store.readSession.mockResolvedValue(record);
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
    const signingIn = signInUts(identity, new AbortController().signal);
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
    const signingIn = signInUts(identity, controller.signal);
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
    const signingIn = signInUts(identity, controller.signal);
    await offline.arrived;
    controller.abort();
    offline.respond(tokenResponse(canonical));
    await expect(signingIn).resolves.toStrictEqual({ kind: 'revocationPending' });
    const pending = { kind: 'revoking', refreshToken: canonical } satisfies Parameters<
      typeof writeSession
    >[0];
    expect(store.writeSession.mock.calls).toStrictEqual([[pending]]);
    const online = installNetwork();
    await expect(signOutUts()).resolves.toStrictEqual({ kind: 'signedOut' });
    expect(online.revocations).toStrictEqual([canonical]);
    expect(store.writeSession.mock.calls).toStrictEqual([[pending], []]);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { REFRESH_TOKEN_REUSE_DETAIL } from '../analytics';
import type { McpAnalytics } from '../analytics';
import {
  createRefreshReuseHandler,
  detectRefreshTokenReuse,
  hashRefreshToken,
  lookupRefreshToken,
  parseRefreshToken,
  parseUnverifiedTokenUserId,
  readTokenBody,
  rememberIssuedRefreshToken,
  type IssuedRefreshToken,
  type RefreshReuseDeps,
  type RefreshReuseStore,
  type TokenRequestContext,
} from './refresh-reuse';

function makeDeps() {
  const tokens = new Map<string, IssuedRefreshToken>();
  const store: RefreshReuseStore = {
    getRefreshToken: async hash => tokens.get(hash) ?? null,
    rememberRefreshToken: async (hash, parts, _expiresAt, presentedHash) => {
      for (const token of tokens.values()) {
        if (token.userId === parts.userId && token.grantId === parts.grantId) {
          token.current = false;
          token.previous = false;
        }
      }
      if (presentedHash !== null) {
        const presented = tokens.get(presentedHash);
        if (presented?.userId === parts.userId && presented.grantId === parts.grantId) {
          presented.previous = true;
        }
      }
      tokens.set(hash, { ...parts, current: true, previous: false });
    },
    forgetRefreshTokens: async parts => {
      for (const [hash, token] of tokens) {
        if (token.userId === parts.userId && token.grantId === parts.grantId) tokens.delete(hash);
      }
    },
  };
  return { tokens, store, revokeGrant: vi.fn(async (_grantId: string, _userId: string) => {}) };
}

/**
 * The same store as `makeDeps`, but it honours the `expiresAt` the guard
 * passes and the `nowIso` it reads with: a row is returned only while the
 * clock has not passed it. `makeDeps` ignores both forever, so it cannot show
 * whether the history outlives the grant.
 */
function makeTtlDeps() {
  const rows = new Map<string, IssuedRefreshToken & { expiresAt: string }>();
  const store: RefreshReuseStore = {
    getRefreshToken: async (hash, nowIso) => {
      const row = rows.get(hash);
      if (!row || row.expiresAt <= nowIso) return null;
      return {
        userId: row.userId,
        grantId: row.grantId,
        current: row.current,
        previous: row.previous,
      };
    },
    rememberRefreshToken: async (hash, parts, expiresAt, presentedHash) => {
      for (const row of rows.values()) {
        if (row.userId === parts.userId && row.grantId === parts.grantId) {
          row.current = false;
          row.previous = false;
        }
      }
      if (presentedHash !== null) {
        const presented = rows.get(presentedHash);
        if (presented?.userId === parts.userId && presented.grantId === parts.grantId) {
          presented.previous = true;
          presented.expiresAt = expiresAt;
        }
      }
      rows.set(hash, { ...parts, current: true, previous: false, expiresAt });
    },
    forgetRefreshTokens: async parts => {
      for (const [hash, row] of rows) {
        if (row.userId === parts.userId && row.grantId === parts.grantId) rows.delete(hash);
      }
    },
  };
  return {
    rows,
    store,
    revokeGrant: vi.fn(async (_grantId: string, _userId: string) => {}),
  };
}

function refreshRequest(refreshToken: string, origin?: string): Request {
  return new Request('https://kilo-mcp.test/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(origin ? { Origin: origin } : {}),
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: 'client-1',
    }),
  });
}

function codeRequest(): Request {
  return new Request('https://kilo-mcp.test/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=authorization_code&code=code',
  });
}

/** `Promise.withResolvers`, absent from this service's ES2022 lib. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>(settle => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** The handler's steps in order: read the body, look the token up, then decide. */
async function guard(request: Request, deps: RefreshReuseDeps): Promise<Response | null> {
  const body = await readTokenBody(request);
  if (body.kind !== 'form') return null;
  const refreshToken =
    body.params.get('grant_type') === 'refresh_token' ? body.params.get('refresh_token') : null;
  const issued = refreshToken === null ? null : await lookupRefreshToken(refreshToken, deps);
  return detectRefreshTokenReuse(request, body.params, deps, issued);
}

describe('parseRefreshToken', () => {
  it('splits the library token format into user and grant', () => {
    expect(parseRefreshToken('user-1:grant-1:secret')).toEqual({
      userId: 'user-1',
      grantId: 'grant-1',
    });
  });

  it.each(['nope', 'a:b', 'a:b:c:d', ':grant:secret', 'user::secret', 'user:grant:'])(
    'rejects malformed token %s',
    token => expect(parseRefreshToken(token)).toBeNull()
  );
});

describe('parseUnverifiedTokenUserId', () => {
  it('returns a well-formed account id from the token prefix', () => {
    expect(parseUnverifiedTokenUserId('user-1:grant-1:secret')).toBe('user-1');
    expect(parseUnverifiedTokenUserId('user.name_1/x-y:grant-1:secret')).toBe('user.name_1/x-y');
  });

  it('caps the id and rejects disallowed characters or a malformed token', () => {
    expect(parseUnverifiedTokenUserId(`u${'x'.repeat(128)}:grant:secret`)).toBeNull();
    expect(parseUnverifiedTokenUserId(`u${'x'.repeat(127)}:grant:secret`)).toBe(
      `u${'x'.repeat(127)}`
    );
    for (const token of [
      'nope',
      'a:b',
      ':grant:secret',
      'user:grant:',
      'bad id:grant:secret',
      'user%20id:grant:secret',
      'user@example.com:grant:secret',
    ]) {
      expect(parseUnverifiedTokenUserId(token)).toBeNull();
    }
  });
});

describe('detectRefreshTokenReuse', () => {
  it('does not revoke a grant when only its public token parts match', async () => {
    const deps = makeDeps();
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:real' }), deps);
    expect(await guard(refreshRequest('u:g:forged'), deps)).toBeNull();
    expect(deps.revokeGrant).not.toHaveBeenCalled();
  });

  it('leaves unknown and malformed tokens to the library', async () => {
    const deps = makeDeps();
    for (const token of ['u:g:first', 'nope', 'u:g:']) {
      expect(await guard(refreshRequest(token), deps)).toBeNull();
    }
    expect(deps.revokeGrant).not.toHaveBeenCalled();
  });

  it('accepts the token the provider rotated away from and keeps its successor current', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    await handle(codeRequest(), async () => Response.json({ refresh_token: 'u:g:first' }));
    expect(
      (
        await handle(refreshRequest('u:g:first'), async () =>
          Response.json({ refresh_token: 'u:g:second' })
        )
      ).status
    ).toBe(200);
    // The provider accepts the current and the immediately previous token, so
    // this rotation is the tolerated race/lost-response case, not a replay.
    expect(
      (
        await handle(refreshRequest('u:g:first'), async () =>
          Response.json({ refresh_token: 'u:g:third' })
        )
      ).status
    ).toBe(200);
    expect(deps.revokeGrant).not.toHaveBeenCalled();
    expect(deps.tokens.get(await hashRefreshToken('u:g:third'))?.current).toBe(true);
    expect(deps.tokens.get(await hashRefreshToken('u:g:first'))?.previous).toBe(true);
    expect(deps.tokens.get(await hashRefreshToken('u:g:second'))?.current).toBe(false);
    expect(deps.tokens.get(await hashRefreshToken('u:g:second'))?.previous).toBe(false);
  });

  it('revokes a token older than the previous one and answers with the reuse error', async () => {
    const deps = makeDeps();
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:second' }),
      deps,
      'u:g:first'
    );
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:third' }),
      deps,
      'u:g:second'
    );
    const response = await guard(refreshRequest('u:g:first', 'https://client.test'), deps);
    expect(response?.status).toBe(400);
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(response?.headers.get('Access-Control-Allow-Origin')).toBe('https://client.test');
    expect(await response?.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token reuse detected; the grant has been revoked.',
    });
    expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith('g', 'u');
  });

  it('revokes the token a previous-token acceptance superseded', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    // R1 is presented while R2 is current, so the provider issues R3 and keeps
    // R1 acceptable; R2 is now neither token the provider accepts.
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:second' }),
      deps,
      'u:g:first'
    );
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:third' }),
      deps,
      'u:g:first'
    );

    // R1 is the previous token again, so presenting it is forwarded.
    expect(
      (
        await handle(refreshRequest('u:g:first'), async () =>
          Response.json({ refresh_token: 'u:g:fourth' })
        )
      ).status
    ).toBe(200);
    expect(deps.revokeGrant).not.toHaveBeenCalled();

    // R2 is neither current nor previous — the provider would refuse it, so
    // the guard revokes instead of forwarding a doomed request.
    const middle = await guard(refreshRequest('u:g:second'), deps);
    expect(middle?.status).toBe(400);
    expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith('g', 'u');
  });

  it('forgets the revoked grant’s hashes and leaves a live grant’s alone', async () => {
    const deps = makeDeps();
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:second' }),
      deps,
      'u:g:first'
    );
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:third' }),
      deps,
      'u:g:second'
    );
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:other:live' }), deps);

    expect(await guard(refreshRequest('u:g:first'), deps)).not.toBeNull();

    // A revoked grant's hashes can never authenticate another replay, so they
    // are dropped with the revocation instead of waiting for the history TTL.
    expect(deps.tokens.has(await hashRefreshToken('u:g:first'))).toBe(false);
    expect(deps.tokens.has(await hashRefreshToken('u:g:third'))).toBe(false);
    expect([...deps.tokens.values()].map(token => token.grantId)).toEqual(['other']);
  });

  it('uses the stored identity rather than parsing the presented token for revocation', async () => {
    const deps = makeDeps();
    deps.tokens.set(await hashRefreshToken('not:trusted:parts'), {
      userId: 'stored-user',
      grantId: 'stored-grant',
      current: false,
      previous: false,
    });
    await guard(refreshRequest('not:trusted:parts'), deps);
    expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith('stored-grant', 'stored-user');
  });

  it('still detects a token older than the previous one late in the one-month session', async () => {
    vi.useFakeTimers();
    try {
      // Day 0: the code exchange issues the first token, then two rotations.
      vi.setSystemTime(Date.UTC(2026, 0, 1, 12));
      const deps = makeTtlDeps();
      await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
      await rememberIssuedRefreshToken(
        Response.json({ refresh_token: 'u:g:second' }),
        deps,
        'u:g:first'
      );
      await rememberIssuedRefreshToken(
        Response.json({ refresh_token: 'u:g:third' }),
        deps,
        'u:g:second'
      );

      // Day 29: the last full day of the session. With a history shorter than
      // the session this revoked row would be gone, the guard would forward the
      // replay, and the provider would refuse it without ending the session —
      // the replay would stay undetected. The history must cover the whole
      // session the provider serves.
      vi.setSystemTime(Date.UTC(2026, 0, 30, 12));
      const response = await guard(refreshRequest('u:g:first'), deps);
      expect(response?.status).toBe(400);
      expect(await response?.json()).toEqual({
        error: 'invalid_grant',
        error_description: 'Refresh token reuse detected; the grant has been revoked.',
      });
      expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith('g', 'u');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves wrong media types, ambiguous parameters and non-refresh requests to the library', async () => {
    const deps = makeDeps();
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:second' }), deps);
    for (const request of [
      new Request('https://kilo-mcp.test/token'),
      new Request('https://kilo-mcp.test/mcp', { method: 'POST', body: '{}' }),
      new Request('https://kilo-mcp.test/token', {
        method: 'POST',
        body: 'grant_type=refresh_token&refresh_token=u:g:first',
      }),
      new Request('https://kilo-mcp.test/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token&refresh_token=u:g:second&refresh_token=u:g:first',
      }),
      new Request('https://kilo-mcp.test/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code&refresh_token=u:g:first',
      }),
      refreshRequest(''),
    ]) {
      expect(await guard(request, deps)).toBeNull();
    }
    expect(deps.revokeGrant).not.toHaveBeenCalled();
  });

  it('records the destroyed session with the account and a fixed detail', async () => {
    const oauthSignIn = vi.fn();
    const deps = { ...makeDeps(), analytics: () => ({ oauthSignIn }) as unknown as McpAnalytics };
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:second' }),
      deps,
      'u:g:first'
    );
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:third' }),
      deps,
      'u:g:second'
    );

    expect(await guard(refreshRequest('u:g:first'), deps)).not.toBeNull();
    expect(oauthSignIn).toHaveBeenCalledExactlyOnceWith({
      phase: 'failed',
      identity: { kiloUserId: 'u', organizationId: null },
      reason: 'invalid_grant',
      detail: REFRESH_TOKEN_REUSE_DETAIL,
    });
  });

  it('emits nothing when the guard forwards the request', async () => {
    const oauthSignIn = vi.fn();
    const deps = { ...makeDeps(), analytics: () => ({ oauthSignIn }) as unknown as McpAnalytics };
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);

    for (const token of ['u:g:first', 'u:g:unknown']) {
      expect(await guard(refreshRequest(token), deps)).toBeNull();
    }
    expect(deps.revokeGrant).not.toHaveBeenCalled();
    expect(oauthSignIn).not.toHaveBeenCalled();
  });
});

describe('rememberIssuedRefreshToken', () => {
  it('stores full token hashes only, isolating grants and users', async () => {
    const deps = makeDeps();
    for (const token of ['u:g:first', 'u:other:secret', 'other:g:secret', 'u:g:second']) {
      await rememberIssuedRefreshToken(Response.json({ refresh_token: token }), deps);
      expect(deps.tokens.has(token)).toBe(false);
    }
    expect(deps.tokens.get(await hashRefreshToken('u:g:first'))?.current).toBe(false);
    for (const token of ['u:other:secret', 'other:g:secret', 'u:g:second']) {
      expect(deps.tokens.get(await hashRefreshToken(token))?.current).toBe(true);
    }
  });

  it('ignores failed, empty and malformed token responses', async () => {
    const deps = makeDeps();
    for (const response of [
      Response.json({ refresh_token: 'u:g:first' }, { status: 503 }),
      new Response('not json'),
      Response.json({ access_token: 'access' }),
      Response.json({ refresh_token: 1 }),
      Response.json({ refresh_token: 'malformed' }),
    ])
      await rememberIssuedRefreshToken(response, deps);
    expect(deps.tokens.size).toBe(0);
  });
});

describe('createRefreshReuseHandler (one per named DO)', () => {
  it('serializes concurrent uses of one token, accepting the second as the previous token', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:current' }), deps);
    let issued = 0;
    const forward = vi.fn(async () => Response.json({ refresh_token: `u:g:next-${++issued}` }));
    const responses = await Promise.all([
      handle(refreshRequest('u:g:current'), forward),
      handle(refreshRequest('u:g:current'), forward),
    ]);
    // Two processes refreshing at once is the case the provider tolerates: the
    // second presents the token the first rotated away from.
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(deps.revokeGrant).not.toHaveBeenCalled();
    expect(deps.tokens.get(await hashRefreshToken('u:g:next-2'))?.current).toBe(true);
    expect(deps.tokens.get(await hashRefreshToken('u:g:next-1'))?.current).toBe(false);
    expect(deps.tokens.get(await hashRefreshToken('u:g:next-1'))?.previous).toBe(false);
    expect(deps.tokens.get(await hashRefreshToken('u:g:current'))?.previous).toBe(true);
  });

  it('attributes only a stored hash to an account and marks the rest unverified', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    // A stored row proves the account: the token's own prefix claims another.
    deps.tokens.set(await hashRefreshToken('claimed:g:secret'), {
      userId: 'stored-user',
      grantId: 'g',
      current: true,
      previous: false,
    });
    const seen: TokenRequestContext[] = [];
    const forward = vi.fn(async (_request: Request, context: TokenRequestContext) => {
      seen.push(context);
      return Response.json({ refresh_token: 'u:g:next' });
    });
    await handle(codeRequest(), forward);
    await handle(refreshRequest('claimed:g:secret'), forward);
    await handle(refreshRequest('u-7:g:secret'), forward);
    await handle(refreshRequest('bad id:g:secret'), forward);
    await handle(refreshRequest('nope'), forward);
    expect(seen).toEqual([
      { tokenUserId: null, unverifiedTokenUserId: null },
      { tokenUserId: 'stored-user', unverifiedTokenUserId: null },
      { tokenUserId: null, unverifiedTokenUserId: 'u-7' },
      { tokenUserId: null, unverifiedTokenUserId: null },
      { tokenUserId: null, unverifiedTokenUserId: null },
    ]);
  });

  it('reads the presented hash once for both the reuse decision and the attribution', async () => {
    const deps = makeDeps();
    const getRefreshToken = vi.spyOn(deps.store, 'getRefreshToken');
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:current' }), deps);
    const handle = createRefreshReuseHandler(deps);
    const forward = vi.fn(async () => new Response('nope', { status: 400 }));
    await handle(refreshRequest('u:g:current'), forward);
    expect(getRefreshToken).toHaveBeenCalledTimes(1);
  });

  it.each(['/mcp', '/register', '/authorize', '/.well-known/oauth-authorization-server', '/token'])(
    'never clones an unrelated response body (%s GET)',
    async path => {
      const deps = makeDeps();
      const response = Response.json({ refresh_token: 'u:g:must-not-be-recorded' });
      const clone = vi.spyOn(response, 'clone');
      expect(
        await createRefreshReuseHandler(deps)(
          new Request(`https://kilo-mcp.test${path}`),
          async () => response
        )
      ).toBe(response);
      expect(clone).not.toHaveBeenCalled();
      expect(deps.tokens.size).toBe(0);
    }
  );

  it('records code exchange, accepts successive rotations and rejects old history after recreation', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    await handle(
      new Request('https://kilo-mcp.test/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code&code=code',
      }),
      async () => Response.json({ refresh_token: 'u:g:first' })
    );
    expect(
      (
        await handle(refreshRequest('u:g:first'), async () =>
          Response.json({ refresh_token: 'u:g:second' })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await handle(refreshRequest('u:g:second'), async () =>
          Response.json({ refresh_token: 'u:g:third' })
        )
      ).status
    ).toBe(200);
    const forward = vi.fn();
    const replay = await createRefreshReuseHandler(deps)(refreshRequest('u:g:first'), forward);
    expect(replay.status).toBe(400);
    expect(forward).not.toHaveBeenCalled();
    expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith('g', 'u');
  });

  it('a failed exchange does not poison the queue or consume the token, and retry succeeds', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:current' }), deps);
    await expect(
      handle(refreshRequest('u:g:current'), async () => {
        throw new Error('storage unavailable');
      })
    ).rejects.toThrow('storage unavailable');
    expect(
      (
        await handle(refreshRequest('u:g:current'), async () =>
          Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
        )
      ).status
    ).toBe(503);
    expect(
      (
        await handle(refreshRequest('u:g:current'), async () =>
          Response.json({ refresh_token: 'u:g:next' })
        )
      ).status
    ).toBe(200);
    expect(deps.revokeGrant).not.toHaveBeenCalled();
  });

  it('runs exchanges for distinct grants, auth codes and malformed tokens concurrently', async () => {
    const deps = makeDeps();
    const handle = createRefreshReuseHandler(deps);
    let inFlight = 0;
    let maxInFlight = 0;
    const enter = () => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
    };
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const first = handle(refreshRequest('u:g:secret'), async () => {
      enter();
      try {
        firstStarted.resolve();
        await releaseFirst.promise;
        return Response.json({ refresh_token: 'u:g:next' });
      } finally {
        inFlight -= 1;
      }
    });
    await firstStarted.promise;

    const releaseOthers = deferred();
    const started = [deferred(), deferred(), deferred(), deferred()];
    const forwardFor = (index: number, refreshToken: string) =>
      vi.fn(async () => {
        enter();
        try {
          started[index]!.resolve();
          await releaseOthers.promise;
          return Response.json({ refresh_token: refreshToken });
        } finally {
          inFlight -= 1;
        }
      });
    const forwards = [
      forwardFor(0, 'u:other-grant:next'),
      forwardFor(1, 'other-user:g:next'),
      forwardFor(2, 'u2:g2:code'),
      forwardFor(3, 'u3:g3:next'),
    ];
    const others = [
      handle(refreshRequest('u:other-grant:secret'), forwards[0]!),
      handle(refreshRequest('other-user:g:secret'), forwards[1]!),
      handle(codeRequest(), forwards[2]!),
      handle(refreshRequest('malformed'), forwards[3]!),
    ];

    // Hold u:g in flight while a different grant for the same user, the same
    // grant for a different user, an authorization-code exchange, and a
    // malformed token all overlap in forward and run to completion.
    await Promise.all(started.map(signal => signal.promise));
    expect(maxInFlight).toBe(5);
    releaseOthers.resolve();

    const otherResponses = await Promise.all(others);
    expect(otherResponses.map(response => response.status)).toEqual([200, 200, 200, 200]);
    expect(forwards.map(forward => forward.mock.calls.length)).toEqual([1, 1, 1, 1]);

    releaseFirst.resolve();
    expect((await first).status).toBe(200);
  });

  it('serializes exchanges for the same grant across different tokens through history persistence', async () => {
    const deps = makeDeps();
    const order: string[] = [];
    const firstHash = await hashRefreshToken('u:g:first');
    const secondHash = await hashRefreshToken('u:g:second');
    const thirdHash = await hashRefreshToken('u:g:third');
    const firstNextHash = await hashRefreshToken('u:g:next-1');

    const firstForwardStarted = deferred();
    const releaseFirstForward = deferred();
    const firstRememberStarted = deferred();
    const releaseFirstRemember = deferred();
    const secondForwardStarted = deferred();
    const releaseSecondForward = deferred();

    const baseGet = deps.store.getRefreshToken.bind(deps.store);
    const getRefreshToken = vi
      .spyOn(deps.store, 'getRefreshToken')
      .mockImplementation(async (hash, nowIso) => {
        if (hash === firstHash) order.push('first:lookup');
        if (hash === secondHash) order.push('second:lookup');
        if (hash === thirdHash) order.push('third:lookup');
        return baseGet(hash, nowIso);
      });
    const baseRemember = deps.store.rememberRefreshToken.bind(deps.store);
    vi.spyOn(deps.store, 'rememberRefreshToken').mockImplementation(
      async (hash, parts, expiresAt, presentedHash) => {
        if (hash === firstNextHash) {
          order.push('first:remember:start');
          firstRememberStarted.resolve();
          await releaseFirstRemember.promise;
          await baseRemember(hash, parts, expiresAt, presentedHash);
          order.push('first:remember:end');
          return;
        }
        await baseRemember(hash, parts, expiresAt, presentedHash);
      }
    );

    const handle = createRefreshReuseHandler(deps);
    const runProbe = async (id: string) => {
      const response = await handle(refreshRequest(`probe-${id}:grant-${id}:secret`), async () =>
        Response.json({ refresh_token: `probe-${id}:grant-${id}:next` })
      );
      expect(response.status).toBe(200);
    };

    const first = handle(refreshRequest('u:g:first'), async () => {
      order.push('first:forward:start');
      firstForwardStarted.resolve();
      await releaseFirstForward.promise;
      order.push('first:forward:end');
      return Response.json({ refresh_token: 'u:g:next-1' });
    });
    await firstForwardStarted.promise;

    const secondForward = vi.fn(async () => {
      order.push('second:forward:start');
      secondForwardStarted.resolve();
      await releaseSecondForward.promise;
      order.push('second:forward:end');
      return Response.json({ refresh_token: 'u:g:next-2' });
    });
    const second = handle(refreshRequest('u:g:second'), secondForward);

    // Phase 1: while `first` is held in `forward`, an unrelated grant completes
    // a full exchange; `second` must not have looked up its token or forwarded.
    await runProbe('1');
    expect(getRefreshToken).not.toHaveBeenCalledWith(secondHash, expect.any(String));
    expect(secondForward).not.toHaveBeenCalled();

    // Phase 2: hold `first` inside `rememberRefreshToken`; `second` must still
    // wait until `first`'s durable history write finishes.
    releaseFirstForward.resolve();
    await firstRememberStarted.promise;
    await runProbe('2');
    expect(getRefreshToken).not.toHaveBeenCalledWith(secondHash, expect.any(String));
    expect(secondForward).not.toHaveBeenCalled();

    // Phase 3: once `first` finishes and `second` enters `forward`, a third
    // exchange for the same grant must still serialize behind `second` (proving
    // `first`'s cleanup only deletes the map entry when it is still the tail).
    releaseFirstRemember.resolve();
    await secondForwardStarted.promise;
    const thirdForward = vi.fn(async () => {
      order.push('third:forward:start');
      return Response.json({ refresh_token: 'u:g:next-3' });
    });
    const third = handle(refreshRequest('u:g:third'), thirdForward);
    await runProbe('3');
    expect(getRefreshToken).not.toHaveBeenCalledWith(thirdHash, expect.any(String));
    expect(thirdForward).not.toHaveBeenCalled();

    releaseSecondForward.resolve();
    const responses = await Promise.all([first, second, third]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(order).toEqual([
      'first:lookup',
      'first:forward:start',
      'first:forward:end',
      'first:remember:start',
      'first:remember:end',
      'second:lookup',
      'second:forward:start',
      'second:forward:end',
      'third:lookup',
      'third:forward:start',
    ]);
  });

  it('detects replay when an older token races a rotation on the same grant', async () => {
    const deps = makeDeps();
    await rememberIssuedRefreshToken(Response.json({ refresh_token: 'u:g:first' }), deps);
    await rememberIssuedRefreshToken(
      Response.json({ refresh_token: 'u:g:second' }),
      deps,
      'u:g:first'
    );

    const rememberStarted = deferred();
    const releaseRemember = deferred();
    const thirdHash = await hashRefreshToken('u:g:third');
    const baseRemember = deps.store.rememberRefreshToken.bind(deps.store);
    vi.spyOn(deps.store, 'rememberRefreshToken').mockImplementation(
      async (hash, parts, expiresAt, presentedHash) => {
        if (hash === thirdHash) {
          rememberStarted.resolve();
          await releaseRemember.promise;
        }
        return baseRemember(hash, parts, expiresAt, presentedHash);
      }
    );

    const handle = createRefreshReuseHandler(deps);
    const rotation = handle(refreshRequest('u:g:second'), async () =>
      Response.json({ refresh_token: 'u:g:third' })
    );
    await rememberStarted.promise;

    const replayForward = vi.fn(async () => Response.json({ refresh_token: 'u:g:never' }));
    const racingReplay = handle(refreshRequest('u:g:first'), replayForward);
    const probe = await handle(refreshRequest('probe:grant:secret'), async () =>
      Response.json({ refresh_token: 'probe:grant:next' })
    );
    expect(probe.status).toBe(200);

    releaseRemember.resolve();
    const [rotationResponse, replayResponse] = await Promise.all([rotation, racingReplay]);
    expect(rotationResponse.status).toBe(200);
    expect(replayResponse.status).toBe(400);
    expect(replayForward).not.toHaveBeenCalled();
    expect(deps.revokeGrant).toHaveBeenCalledExactlyOnceWith('g', 'u');
  });

  it('a rejected exchange does not poison exchanges already queued for its grant', async () => {
    const deps = makeDeps();
    const getRefreshToken = vi.spyOn(deps.store, 'getRefreshToken');
    const secondHash = await hashRefreshToken('u:g:second');
    const handle = createRefreshReuseHandler(deps);
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const first = handle(refreshRequest('u:g:first'), async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
      throw new Error('provider unavailable');
    });
    await firstStarted.promise;

    const secondForward = vi.fn(async () => Response.json({ refresh_token: 'u:g:next' }));
    const second = handle(refreshRequest('u:g:second'), secondForward);

    // Let an unrelated grant complete a full exchange while `first` is held in
    // flight so `second` has already passed body reading and queued on `u:g`.
    const probe = await handle(refreshRequest('other:grant:secret'), async () =>
      Response.json({ refresh_token: 'other:grant:next' })
    );
    expect(probe.status).toBe(200);
    expect(getRefreshToken).not.toHaveBeenCalledWith(secondHash, expect.any(String));
    expect(secondForward).not.toHaveBeenCalled();

    releaseFirst.resolve();
    await expect(first).rejects.toThrow('provider unavailable');
    expect((await second).status).toBe(200);
    expect(secondForward).toHaveBeenCalledOnce();
    expect(getRefreshToken).toHaveBeenCalledWith(secondHash, expect.any(String));
  });

  it('does not release an issued response before its history is durable', async () => {
    const deps = makeDeps();
    let fail = true;
    const remember = deps.store.rememberRefreshToken.bind(deps.store);
    deps.store.rememberRefreshToken = async (...args) => {
      if (fail) throw new Error('history unavailable');
      return remember(...args);
    };
    const handle = createRefreshReuseHandler(deps);
    const forward = async () => Response.json({ refresh_token: 'u:g:next' });
    await expect(handle(refreshRequest('u:g:current'), forward)).rejects.toThrow(
      'history unavailable'
    );
    fail = false;
    expect((await handle(refreshRequest('u:g:current'), forward)).status).toBe(200);
  });
});

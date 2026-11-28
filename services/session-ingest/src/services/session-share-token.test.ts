import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult, OkBundle } from '@kilocode/sts-contracts';
import { jwtVerify, SignJWT } from 'jose';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sessionShareDurationSchema } from '@kilocode/session-ingest-contracts';

import { getWorkerDb } from '@kilocode/db/client';
import {
  SESSION_SHARE_TOKEN_AUDIENCE,
  SESSION_SHARE_TOKEN_ISSUER,
  SESSION_SHARE_TOKEN_VERSION,
  resolveSessionShareToken,
  signSessionShareToken,
  verifySessionShareToken,
  type SessionShareTokenEnv,
  type SessionShareTokenOptions,
} from './session-share-token';
import {
  createSecretsComparison,
  SECRETS_COMPARE_EVENT,
  secretsComparison,
} from '../secrets-compare';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

const SESSION_SHARE_TOKEN_TTL_SECONDS = 604800;
const SESSION_SHARE_TOKEN_MAX_TTL_SECONDS = 2592000;

const SECRET = 'session-share-secret-for-tests-32-bytes';
const SESSION_ID = 'ses_12345678901234567890123456';
const PUBLIC_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-08-19T10:00:00.000Z');
const NOW_MS = NOW.getTime();
const NOW_SECONDS = Math.floor(NOW_MS / 1000);
const FIXED_CLOCK: SessionShareTokenOptions = { now: () => NOW };

function makeEnv(minIat = '0'): SessionShareTokenEnv {
  return {
    SESSION_SHARE_JWT_SECRET_PROD: { get: async () => SECRET },
    SESSION_SHARE_TOKEN_MIN_IAT: minIat,
    HYPERDRIVE: { connectionString: 'postgres://test' },
  };
}

async function signPayload(
  payload: Record<string, unknown>,
  options: { secret?: string; alg?: 'HS256' | 'HS384' } = {}
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: options.alg ?? 'HS256' })
    .sign(new TextEncoder().encode(options.secret ?? SECRET));
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: SESSION_SHARE_TOKEN_ISSUER,
    aud: SESSION_SHARE_TOKEN_AUDIENCE,
    version: SESSION_SHARE_TOKEN_VERSION,
    sub: SESSION_ID,
    jti: PUBLIC_ID,
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + SESSION_SHARE_TOKEN_TTL_SECONDS,
    shared_at: NOW_MS,
    duration: '7d',
    include_new_messages: false,
    ...overrides,
  };
}

describe('session share tokens', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(
    sessionShareDurationSchema.options.flatMap(duration =>
      [false, true].map(include_new_messages => ({ duration, include_new_messages }))
    )
  )('enforces selected options $duration / $include_new_messages', async shareOptions => {
    const token = await signSessionShareToken(
      makeEnv(),
      {
        sessionId: SESSION_ID,
        publicId: PUBLIC_ID,
        ...shareOptions,
      },
      FIXED_CLOCK
    );
    const durationSeconds = {
      '1h': 3600,
      '1d': 86400,
      '7d': 604800,
      '30d': 2592000,
      forever: null,
    };
    const seconds = durationSeconds[shareOptions.duration];
    const expectedExpiry = seconds === null ? null : NOW_SECONDS + seconds;
    const payload = await verifySessionShareToken(makeEnv(), token, FIXED_CLOCK);
    expect(payload).toMatchObject(shareOptions);
    if (payload?.version !== SESSION_SHARE_TOKEN_VERSION) throw new Error('Expected current token');
    expect(payload.exp).toBe(expectedExpiry ?? undefined);
    if (expectedExpiry !== null) {
      await expect(
        verifySessionShareToken(makeEnv(), token, {
          now: () => new Date(expectedExpiry * 1000),
        })
      ).resolves.toBeNull();
    } else {
      await expect(
        verifySessionShareToken(makeEnv(), token, {
          now: () => new Date(NOW_MS + 365 * 24 * 60 * 60 * 1000),
        })
      ).resolves.toMatchObject(shareOptions);
    }
  });

  it('keeps original links valid without an expiry or snapshot cutoff', async () => {
    const token = await signPayload({
      iss: SESSION_SHARE_TOKEN_ISSUER,
      aud: SESSION_SHARE_TOKEN_AUDIENCE,
      version: 1,
      sub: SESSION_ID,
      jti: PUBLIC_ID,
      iat: NOW_SECONDS,
    });
    await expect(
      verifySessionShareToken(makeEnv(), token, {
        now: () => new Date(NOW_MS + 365 * 24 * 60 * 60 * 1000),
      })
    ).resolves.toMatchObject({ version: 1, jti: PUBLIC_ID });
    await expect(
      verifySessionShareToken(makeEnv(String(NOW_SECONDS + 1)), token, FIXED_CLOCK)
    ).resolves.toBeNull();
  });

  it('signs a finite lifetime and the exact purpose-bound claims', async () => {
    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID },
      FIXED_CLOCK
    );

    const { payload, protectedHeader } = await jwtVerify(token, new TextEncoder().encode(SECRET), {
      algorithms: ['HS256'],
      currentDate: NOW,
    });

    expect(protectedHeader).toEqual({ alg: 'HS256' });
    expect(payload).toEqual({
      iss: SESSION_SHARE_TOKEN_ISSUER,
      aud: SESSION_SHARE_TOKEN_AUDIENCE,
      version: SESSION_SHARE_TOKEN_VERSION,
      sub: SESSION_ID,
      jti: PUBLIC_ID,
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + SESSION_SHARE_TOKEN_TTL_SECONDS,
      shared_at: NOW_MS,
      duration: '7d',
      include_new_messages: false,
    });
    await expect(verifySessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toEqual(payload);
  });

  it.each([
    ['wrong secret', async () => signPayload(validPayload(), { secret: 'wrong-secret' })],
    ['non-HS256 algorithm', async () => signPayload(validPayload(), { alg: 'HS384' })],
    ['wrong issuer', async () => signPayload(validPayload({ iss: 'another-service' }))],
    ['wrong audience', async () => signPayload(validPayload({ aud: 'ordinary-kilo-token' }))],
    ['legacy version with current claims', async () => signPayload(validPayload({ version: 1 }))],
    ['unknown version', async () => signPayload(validPayload({ version: 3 }))],
    ['malformed subject', async () => signPayload(validPayload({ sub: 'ses_bad' }))],
    ['malformed generation id', async () => signPayload(validPayload({ jti: 'not-a-uuid' }))],
    ['empty generation id', async () => signPayload(validPayload({ jti: '' }))],
    [
      'missing generation id',
      async () => {
        const payload = validPayload();
        delete payload.jti;
        return signPayload(payload);
      },
    ],
    [
      'missing iat',
      async () => {
        const payload = validPayload();
        delete payload.iat;
        return signPayload(payload);
      },
    ],
    [
      'finite token without exp',
      async () => {
        const payload = validPayload();
        delete payload.exp;
        return signPayload(payload);
      },
    ],
    [
      'current token without shared_at',
      async () => {
        const payload = validPayload();
        delete payload.shared_at;
        return signPayload(payload);
      },
    ],
    ['non-positive lifetime', async () => signPayload(validPayload({ exp: NOW_SECONDS }))],
    [
      'lifetime beyond the accepted maximum',
      async () =>
        signPayload(validPayload({ exp: NOW_SECONDS + SESSION_SHARE_TOKEN_MAX_TTL_SECONDS + 1 })),
    ],
    [
      'shared_at outside the issued second',
      async () => signPayload(validPayload({ shared_at: NOW_MS + 1000 })),
    ],
    [
      'missing duration',
      async () => {
        const payload = validPayload();
        delete payload.duration;
        return signPayload(payload);
      },
    ],
    [
      'missing message mode',
      async () => {
        const payload = validPayload();
        delete payload.include_new_messages;
        return signPayload(payload);
      },
    ],
    [
      'invalid message mode',
      async () => signPayload(validPayload({ include_new_messages: 'true' })),
    ],
    ['forever with an expiry', async () => signPayload(validPayload({ duration: 'forever' }))],
    ['unexpected payload claim', async () => signPayload(validPayload({ token: 'ordinary' }))],
  ])('rejects %s tokens', async (_description, createToken) => {
    await expect(
      verifySessionShareToken(makeEnv(), await createToken(), FIXED_CLOCK)
    ).resolves.toBeNull();
  });

  it('accepts a token until its expiry instant and rejects it afterwards', async () => {
    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID },
      FIXED_CLOCK
    );
    const expiresAtMs = (NOW_SECONDS + SESSION_SHARE_TOKEN_TTL_SECONDS) * 1000;

    await expect(
      verifySessionShareToken(makeEnv(), token, {
        now: () => new Date(expiresAtMs - 1),
      })
    ).resolves.toMatchObject({ jti: PUBLIC_ID });
    await expect(
      verifySessionShareToken(makeEnv(), token, {
        now: () => new Date(expiresAtMs),
      })
    ).resolves.toBeNull();
    await expect(
      verifySessionShareToken(makeEnv(), token, {
        now: () => new Date(expiresAtMs + 1000),
      })
    ).resolves.toBeNull();
  });

  it('rejects a token below the global iat cutoff', async () => {
    const token = await signPayload(validPayload());

    await expect(
      verifySessionShareToken(makeEnv(String(NOW_SECONDS + 1)), token, FIXED_CLOCK)
    ).resolves.toBeNull();
  });

  it('accepts tokens at or above the global iat cutoff', async () => {
    const token = await signPayload(validPayload());

    await expect(
      verifySessionShareToken(makeEnv(String(NOW_SECONDS)), token, FIXED_CLOCK)
    ).resolves.toEqual(validPayload());
    await expect(
      verifySessionShareToken(makeEnv(String(NOW_SECONDS - 1)), token, FIXED_CLOCK)
    ).resolves.toEqual(validPayload());
  });

  it.each(['', '-1', '1.5', '1e3', '9007199254740992', 'not-a-number'])(
    'fails closed for malformed cutoff %s',
    async minIat => {
      const token = await signPayload(validPayload());
      await expect(verifySessionShareToken(makeEnv(minIat), token, FIXED_CLOCK)).rejects.toThrow(
        'SESSION_SHARE_TOKEN_MIN_IAT is misconfigured'
      );
    }
  );

  it('does not query the database for an invalid token', async () => {
    await expect(resolveSessionShareToken(makeEnv(), 'not-a-jwt')).resolves.toBeNull();
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('does not query the database for an expired token', async () => {
    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID },
      FIXED_CLOCK
    );

    await expect(
      resolveSessionShareToken(makeEnv(), token, {
        now: () => new Date(NOW_MS + (SESSION_SHARE_TOKEN_TTL_SECONDS + 1) * 1000),
      })
    ).resolves.toBeNull();
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('resolves only the current session generation and returns the content cutoff', async () => {
    const selectResult = vi.fn(async () => [
      {
        sessionId: SESSION_ID,
        kiloUserId: 'usr_123',
        title: 'Shared title',
        ownerName: 'Shared owner',
        gitUrl: 'https://github.com/owner/repo',
        gitBranch: 'main',
        createdAt: '2026-08-19T10:00:00.000Z',
      },
    ]);
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID },
      FIXED_CLOCK
    );

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toEqual({
      sessionId: SESSION_ID,
      publicId: PUBLIC_ID,
      kiloUserId: 'usr_123',
      title: 'Shared title',
      ownerName: 'Shared owner',
      gitUrl: 'https://github.com/owner/repo',
      gitBranch: 'main',
      createdAt: '2026-08-19T10:00:00.000Z',
      contentCutoffMs: NOW_MS,
    });
    expect(selectResult).toHaveBeenCalledTimes(1);
  });

  it('gates organization shares on a live membership', async () => {
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn((_table: unknown, _condition?: unknown) => select),
      where: vi.fn((_condition: unknown) => select),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve([])),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const token = await signSessionShareToken(makeEnv(), {
      sessionId: SESSION_ID,
      publicId: PUBLIC_ID,
    });

    await expect(resolveSessionShareToken(makeEnv(), token)).resolves.toBeNull();
    const condition = select.where.mock.calls[0]?.[0];
    if (!(condition instanceof SQL)) {
      throw new Error('Expected where condition');
    }
    const generated = new PgDialect().sqlToQuery(condition);
    expect(generated.sql).toMatch(/"organizations"\."deleted_at" is null/i);
    expect(generated.sql).toMatch(/"organization_memberships"\."id" is not null/i);
    const joinSql = select.leftJoin.mock.calls
      .map(([, joinCondition]) => new PgDialect().sqlToQuery(joinCondition as SQL).sql)
      .join(' ');
    expect(joinSql).toMatch(/"organization_memberships"\."kilo_user_id"/i);
  });

  it('matches the session public_id to the token generation', async () => {
    let whereCondition: unknown;
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn((condition: unknown) => {
        whereCondition = condition;
        return select;
      }),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve([])),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID },
      FIXED_CLOCK
    );
    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toBeNull();

    if (!(whereCondition instanceof SQL)) {
      throw new Error('Expected a SQL generation predicate');
    }
    const rendered = new PgDialect().sqlToQuery(whereCondition);
    const sql = rendered.sql.toLowerCase();
    expect(sql).toContain('"cli_sessions_v2"."public_id" is not null');
    expect(sql).toContain('"cli_sessions_v2"."public_id" = $2');
    expect(rendered.params).toEqual([SESSION_ID, PUBLIC_ID]);
  });

  it('propagates database failures as operational errors', async () => {
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      then: vi.fn((_resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
        reject(new Error('database unavailable'))
      ),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID },
      FIXED_CLOCK
    );

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).rejects.toThrow(
      'database unavailable'
    );
  });
});

describe('session share tokens with the source comparison', () => {
  const OTHER = 'bundle-share-fixture-other';
  const WRONG_SIGNER = 'wrong-share-fixture-value';

  function okBundle(value: string): OkBundle {
    return {
      status: 'ok',
      workload: 'session-ingest',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-28T00:00:00.000Z',
      secrets: { SESSION_SHARE_JWT_SECRET: { value, version: 1 } },
      missing: [],
    };
  }

  /** A fresh binding per test: the client keeps one bundle per binding for the isolate. */
  function compareEnv(bundleValue: string, minIat = '0') {
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => okBundle(bundleValue));
    const get = vi.fn(async () => SECRET);
    const env: SessionShareTokenEnv = {
      ...makeEnv(minIat),
      SESSION_SHARE_JWT_SECRET_PROD: { get },
      SECRETS_COMPARE_ENABLED: 'true',
      STS: { getBundle },
    };
    return { env, get, getBundle };
  }

  function fakeContext() {
    const pending: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      pending.push(promise);
    });
    return { ctx: { waitUntil }, waitUntil, settle: () => Promise.all(pending) };
  }

  /** The module's isolate hook, backed by a fresh one so every test starts armed. */
  function freshHook() {
    const fresh = createSecretsComparison();
    return vi.spyOn(secretsComparison, 'admitted').mockImplementation(fresh.admitted);
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('compares the value a signed token used and returns the same token', async () => {
    freshHook();
    const { env, get, getBundle } = compareEnv(SECRET);
    const { ctx, waitUntil, settle } = fakeContext();
    const params = { sessionId: SESSION_ID, publicId: PUBLIC_ID };

    const token = await signSessionShareToken(env, params, FIXED_CLOCK, ctx);

    expect(token).toBe(await signSessionShareToken(makeEnv(), params, FIXED_CLOCK));
    await settle();
    expect(get).toHaveBeenCalledOnce();
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(getBundle).toHaveBeenCalledOnce();
    expect(vi.mocked(console.log).mock.calls).toEqual([
      [
        SECRETS_COMPARE_EVENT,
        {
          route: 'session_share_sign',
          secret: 'SESSION_SHARE_JWT_SECRET',
          source: 'secrets-store',
          result: 'match',
        },
      ],
    ]);
  });

  it('compares once per isolate and keeps an accepted payload on a mismatch', async () => {
    freshHook();
    const { env, get, getBundle } = compareEnv(OTHER);
    const pendingBundle = Promise.withResolvers<BundleResult>();
    getBundle.mockReturnValueOnce(pendingBundle.promise);
    const { ctx, waitUntil, settle } = fakeContext();
    const token = await signPayload(validPayload());

    const first = await verifySessionShareToken(env, token, FIXED_CLOCK, ctx);
    const second = await verifySessionShareToken(env, token, FIXED_CLOCK, ctx);
    expect(console.log).not.toHaveBeenCalled();
    pendingBundle.resolve(okBundle(OTHER));
    await settle();

    const expected = await verifySessionShareToken(makeEnv(), token, FIXED_CLOCK);
    expect(expected).toMatchObject({ jti: PUBLIC_ID });
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(get).toHaveBeenCalledTimes(2);
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(getBundle).toHaveBeenCalledOnce();
    expect(vi.mocked(console.log).mock.calls).toEqual([
      [
        SECRETS_COMPARE_EVENT,
        {
          route: 'session_share_verify',
          secret: 'SESSION_SHARE_JWT_SECRET',
          source: 'secrets-store',
          result: 'mismatch',
        },
      ],
    ]);
  });

  it.each([
    [
      'a wrong signature',
      (): Promise<string> => signPayload(validPayload(), { secret: WRONG_SIGNER }),
      '0',
    ],
    ['a malformed token', async (): Promise<string> => 'not-a-jwt', '0'],
    [
      'a token issued before the minimum iat',
      () => signPayload(validPayload()),
      `${NOW_SECONDS + 1}`,
    ],
  ] as const)('never compares after %s and keeps the refusal', async (_case, makeToken, minIat) => {
    const hook = freshHook();
    const { env, getBundle } = compareEnv(WRONG_SIGNER, minIat);
    const { ctx, waitUntil } = fakeContext();

    await expect(
      verifySessionShareToken(env, await makeToken(), FIXED_CLOCK, ctx)
    ).resolves.toBeNull();

    expect(hook).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });
});

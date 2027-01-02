import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testSts } from '../sts-test-fixture';
import { jwtVerify, SignJWT } from 'jose';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sessionShareDurationSchema } from '@kilocode/session-ingest-contracts';

import { getWorkerDb } from '@kilocode/db/client';
import { shared_cloud_agent_sessions } from '@kilocode/db/schema';
import {
  ShareLookupUnavailableError,
  SESSION_SHARE_TOKEN_AUDIENCE,
  SESSION_SHARE_TOKEN_ISSUER,
  SESSION_SHARE_TOKEN_VERSION,
  resolveSessionShareToken,
  revokeSessionShareGenerations,
  signSessionShareToken,
  verifySessionShareToken,
  type SessionShareTokenEnv,
  type SessionShareTokenOptions,
} from './session-share-token';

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
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts({ SESSION_SHARE_JWT_SECRET: SECRET }),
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

describe('revokeSessionShareGenerations', () => {
  it('deletes every share generation for the owner and session IDs, including revoked rows', async () => {
    const deletedTables: unknown[] = [];
    const conditions: unknown[] = [];
    const db = {
      delete: vi.fn((table: unknown) => {
        deletedTables.push(table);
        return {
          where: vi.fn((condition: unknown) => {
            conditions.push(condition);
            return Promise.resolve(undefined);
          }),
        };
      }),
    };
    const otherSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';

    await revokeSessionShareGenerations(db as never, {
      kiloUserId: 'usr_owner',
      sessionIds: [SESSION_ID, otherSessionId],
    });

    expect(deletedTables).toEqual([shared_cloud_agent_sessions]);
    expect(conditions).toHaveLength(1);
    const condition = conditions[0];
    if (!(condition instanceof SQL)) {
      throw new Error('Expected a share delete predicate');
    }
    const rendered = new PgDialect().sqlToQuery(condition);
    const renderedSql = rendered.sql.toLowerCase();
    expect(renderedSql).toContain('"shared_cloud_agent_sessions"."kilo_user_id" = $1');
    expect(renderedSql).toContain('"shared_cloud_agent_sessions"."session_id" in ($2, $3)');
    expect(renderedSql).not.toContain('revoked_at');
    expect(rendered.params).toEqual(['usr_owner', SESSION_ID, otherSessionId]);
  });

  it('performs no query when there are no session IDs to delete', async () => {
    const deleteFn = vi.fn();
    const db = { delete: deleteFn };

    await revokeSessionShareGenerations(db as never, { kiloUserId: 'usr_owner', sessionIds: [] });

    expect(deleteFn).not.toHaveBeenCalled();
  });
});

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
      organizationId: null,
      title: 'Shared title',
      ownerName: 'Shared owner',
      gitUrl: 'https://github.com/owner/repo',
      gitBranch: 'main',
      createdAt: '2026-08-19T10:00:00.000Z',
      sharedAtMs: NOW_MS,
      contentCutoffMs: NOW_MS,
      hosted: false,
      cloudAgentSessionId: null,
      includeNewMessages: false,
      syncRevision: null,
      nativePublication: false,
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
    let whereCalls = 0;
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn((condition: unknown) => {
        // The legacy generation predicate is the first read; the share-table fallback follows it.
        if (whereCalls++ === 0) whereCondition = condition;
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

  it('resolves a hosted share through the share table without a session row', async () => {
    const selectResult = vi
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          sessionId: SESSION_ID,
          kiloUserId: 'usr_123',
          organizationId: null,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          ownerName: 'Shared owner',
          createdAt: '2026-08-19T10:00:00.000Z',
        },
      ])
      // The hosted repository enrichment reads the workspace manifest.
      .mockResolvedValue([]);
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
      { sessionId: SESSION_ID, publicId: PUBLIC_ID, nativePublication: true },
      FIXED_CLOCK
    );

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toEqual({
      sessionId: SESSION_ID,
      publicId: PUBLIC_ID,
      kiloUserId: 'usr_123',
      organizationId: null,
      title: null,
      ownerName: 'Shared owner',
      gitUrl: null,
      gitBranch: null,
      createdAt: '2026-08-19T10:00:00.000Z',
      sharedAtMs: NOW_MS,
      contentCutoffMs: NOW_MS,
      hosted: true,
      cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      includeNewMessages: false,
      syncRevision: null,
      nativePublication: true,
    });
  });

  it('shows a frozen hosted share the title signed into it, not a later rename', async () => {
    const selectResult = vi
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValueOnce([
        {
          sessionId: SESSION_ID,
          kiloUserId: 'usr_123',
          organizationId: null,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          // The legacy copy is stale: the live hosted title is read only for a live share.
          title: 'Legacy alpha title',
          ownerName: 'Shared owner',
          gitUrl: null,
          gitBranch: null,
          createdAt: '2026-08-19T10:00:00.000Z',
        },
      ])
      .mockResolvedValue([]);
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
      {
        sessionId: SESSION_ID,
        publicId: PUBLIC_ID,
        include_new_messages: false,
        syncRevision: 4,
        frozenTitle: 'Published title',
        nativePublication: true,
      },
      FIXED_CLOCK
    );

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toMatchObject({
      hosted: true,
      title: 'Published title',
      includeNewMessages: false,
      syncRevision: 4,
    });
  });

  it('keeps a frozen hosted share untitled when it published no title', async () => {
    const selectResult = vi
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValueOnce([
        {
          sessionId: SESSION_ID,
          kiloUserId: 'usr_123',
          organizationId: null,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          // A rename after publication would update this legacy copy.
          title: 'Renamed after publish',
          ownerName: 'Shared owner',
          gitUrl: null,
          gitBranch: null,
          createdAt: '2026-08-19T10:00:00.000Z',
        },
      ])
      .mockResolvedValue([]);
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
      {
        sessionId: SESSION_ID,
        publicId: PUBLIC_ID,
        include_new_messages: false,
        syncRevision: 4,
        nativePublication: true,
      },
      FIXED_CLOCK
    );

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toMatchObject({
      hosted: true,
      title: null,
      includeNewMessages: false,
      syncRevision: 4,
    });
  });

  it('keeps the legacy title of a frozen token that predates the publication claim', async () => {
    const selectResult = vi
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValueOnce([
        {
          sessionId: SESSION_ID,
          kiloUserId: 'usr_123',
          organizationId: null,
          cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
          title: 'Legacy alpha title',
          ownerName: 'Shared owner',
          gitUrl: null,
          gitBranch: null,
          createdAt: '2026-08-19T10:00:00.000Z',
        },
      ])
      .mockResolvedValue([]);
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    // A version-2 token minted before this change carries no native marker and no frozen title.
    const token = await signPayload(validPayload());

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toMatchObject({
      hosted: true,
      nativePublication: false,
      title: 'Legacy alpha title',
      includeNewMessages: false,
    });
  });

  it('reads a later rename only for a live hosted share, never for a frozen one', async () => {
    const resolvedRow = {
      sessionId: SESSION_ID,
      kiloUserId: 'usr_123',
      organizationId: null,
      cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      title: 'Legacy alpha title',
      ownerName: 'Shared owner',
      gitUrl: null,
      gitBranch: null,
      createdAt: '2026-08-19T10:00:00.000Z',
    };
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve([resolvedRow])),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const summaryCalls: string[] = [];
    const env: SessionShareTokenEnv = {
      ...makeEnv(),
      STS: {
        ...testSts({ SESSION_SHARE_JWT_SECRET: SECRET }),
        mintTokens: async () => ({
          status: 'ok' as const,
          tokens: [
            {
              status: 'issued' as const,
              audience: 'session-sync',
              scope: 'session-sync:summaries.read',
              token: 'summary-token',
              jti: 'summary-jti',
              expiresAt: 9_999_999_999,
            },
          ],
        }),
      } as unknown as SessionShareTokenEnv['STS'],
      SESSION_SYNC: {
        fetch: async (input: RequestInfo | URL) => {
          summaryCalls.push(String(input instanceof Request ? input.url : input));
          return Response.json({
            sessionID: SESSION_ID,
            tenant: { type: 'user', id: 'usr_123' },
            title: 'Renamed after publish',
            status: null,
            statusUpdatedAt: null,
            createdAt: NOW_MS,
            updatedAt: NOW_MS,
            lastActivityAt: NOW_MS,
            cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
            createdOnPlatform: null,
          });
        },
      } as unknown as Fetcher,
    };

    const frozen = await signSessionShareToken(
      makeEnv(),
      {
        sessionId: SESSION_ID,
        publicId: PUBLIC_ID,
        include_new_messages: false,
        syncRevision: 4,
        nativePublication: true,
      },
      FIXED_CLOCK
    );
    await expect(resolveSessionShareToken(env, frozen, FIXED_CLOCK)).resolves.toMatchObject({
      hosted: true,
      title: null,
    });
    expect(summaryCalls).toEqual([]);

    const live = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID, include_new_messages: true },
      FIXED_CLOCK
    );
    await expect(resolveSessionShareToken(env, live, FIXED_CLOCK)).resolves.toMatchObject({
      hosted: true,
      title: 'Renamed after publish',
    });
    expect(summaryCalls).toHaveLength(1);
  });

  it('keeps a version-1 hosted link a live share', async () => {
    const selectResult = vi.fn(async () => [
      {
        sessionId: SESSION_ID,
        kiloUserId: 'usr_123',
        organizationId: null,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        title: 'Legacy title',
        ownerName: 'Shared owner',
        gitUrl: null,
        gitBranch: null,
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
    const token = await signPayload({
      iss: SESSION_SHARE_TOKEN_ISSUER,
      aud: SESSION_SHARE_TOKEN_AUDIENCE,
      version: 1,
      sub: SESSION_ID,
      jti: PUBLIC_ID,
      iat: NOW_SECONDS,
    });

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toMatchObject({
      hosted: true,
      includeNewMessages: true,
      syncRevision: null,
      title: 'Legacy title',
    });
  });

  it('stops resolving a revoked or rotated share link', async () => {
    // Both a revoked generation and a rotated-out predecessor leave no live share row.
    const selectResult = vi
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    let shareCondition: unknown;
    let whereCalls = 0;
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn((condition: unknown) => {
        if (whereCalls++ === 1) shareCondition = condition;
        return select;
      }),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID, nativePublication: true },
      FIXED_CLOCK
    );
    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toBeNull();

    if (!(shareCondition instanceof SQL)) {
      throw new Error('Expected a share-table predicate');
    }
    const rendered = new PgDialect().sqlToQuery(shareCondition);
    expect(rendered.sql.toLowerCase()).toContain(
      '"shared_cloud_agent_sessions"."revoked_at" is null'
    );
    expect(rendered.params).toContain(PUBLIC_ID);
    expect(rendered.params).toContain(SESSION_ID);
  });

  it('rejects blocked, erasure-disabled, and missing owners in both share lookups', async () => {
    const whereConditions: unknown[] = [];
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn((condition: unknown) => {
        whereConditions.push(condition);
        return select;
      }),
      limit: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve([])),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => select) } as never);

    const token = await signSessionShareToken(
      makeEnv(),
      { sessionId: SESSION_ID, publicId: PUBLIC_ID, nativePublication: true },
      FIXED_CLOCK
    );
    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).resolves.toBeNull();
    expect(whereConditions).toHaveLength(2);

    for (const condition of whereConditions) {
      if (!(condition instanceof SQL)) {
        throw new Error('Expected a share lookup predicate');
      }
      const sql = new PgDialect().sqlToQuery(condition).sql.toLowerCase();
      expect(sql).toContain('"kilocode_users"."id" is not null');
      expect(sql).toContain('"kilocode_users"."blocked_at" is null');
      expect(sql).toContain('"kilocode_users"."blocked_reason" is null');
    }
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

    await expect(resolveSessionShareToken(makeEnv(), token, FIXED_CLOCK)).rejects.toBeInstanceOf(
      ShareLookupUnavailableError
    );
  });
});

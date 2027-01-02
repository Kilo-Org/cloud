import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { SignJWT } from 'jose';
import { SQL } from 'drizzle-orm';
import { cli_session_retirements } from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import { testSts } from './sts-test-fixture';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: ExecutionContext;
    constructor() {
      this.env = undefined;
      this.ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
    }
  },
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('./dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
}));

vi.mock('./dos/SessionAccessCacheDO', () => ({
  SessionAccessCacheDO: class SessionAccessCacheDO {},
  getSessionAccessCacheDO: vi.fn(),
}));

vi.mock('./dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

import worker, { app } from './index';
import { STS_ENV, invalidateBearer, stsOnlyFetch } from './test-support/sts-request-auth';
import { getWorkerDb } from '@kilocode/db/client';
import { getSessionIngestDO } from './dos/SessionIngestDO';
import { getSessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import { signSessionShareToken } from './services/session-share-token';
import { drainSessionErases } from './services/session-erasure';
import {
  resolveAccessibleKiloSession,
  type AccessibleKiloSession,
} from './services/session-access';
import type { Env } from './env';

type TestBindings = {
  HYPERDRIVE: { connectionString: string };
  SESSION_INGEST_DO: unknown;
  SESSION_ACCESS_CACHE_DO: unknown;
  NEXTAUTH_SECRET: unknown;
  NEXTAUTH_SECRET_RAW?: string;
  STS: ReturnType<typeof testSts>;
  SESSION_SHARE_TOKEN_MIN_IAT: string;
  SESSION_SYNC?: Fetcher;
};

/** One cli_sessions_v2 row as the legacy share query selects it. */
function legacyShareRow() {
  return {
    sessionId: 'ses_12345678901234567890123456',
    kiloUserId: 'usr_123',
    organizationId: null,
    cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    title: 'Legacy share',
    ownerName: 'Shared owner',
    gitUrl: null,
    gitBranch: null,
    createdAt: '2026-08-19T09:00:00.000Z',
  };
}

function makeDbFakes() {
  const selectResult = vi.fn<() => Promise<unknown[]>>(async () => []);
  let whereCondition: unknown;
  const select = {
    from: vi.fn(() => select),
    leftJoin: vi.fn(() => select),
    where: vi.fn((condition: unknown) => {
      whereCondition = condition;
      return select;
    }),
    limit: vi.fn(() => select),
    unionAll: vi.fn(async () =>
      (await selectResult()).map(row => ({
        sourcePriority: 1,
        ...(row as Record<string, unknown>),
      }))
    ),
    for: vi.fn(() => select),
    then: vi.fn((resolve: (v: unknown) => unknown) => resolve(selectResult())),
  };

  const db = {
    select: vi.fn(() => select),
  };

  return { db, selectResult, selectCondition: () => whereCondition };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const defaultEnv: TestBindings = {
  ...STS_ENV,
  HYPERDRIVE: { connectionString: 'postgres://test' },
  SESSION_INGEST_DO: {},
  SESSION_ACCESS_CACHE_DO: {},
  NEXTAUTH_SECRET: {},
  NEXTAUTH_SECRET_RAW: 'secret',
  STS: testSts({
    NEXTAUTH_SECRET: 'secret',
    INTERNAL_API_SECRET: 'internal-secret',
    SESSION_SHARE_JWT_SECRET: 'session-share-secret-for-tests-32-bytes',
  }),
  SESSION_SHARE_TOKEN_MIN_IAT: '0',
};

describe('session access invalidation route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', stsOnlyFetch);
  });

  it('rejects invalidation without the internal secret', async () => {
    const cache = { invalidateOrganization: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      cache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );

    const res = await app.request(
      '/internal/session-access/invalidate',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kiloUserId: 'usr_removed',
          organizationId: '11111111-1111-4111-8111-111111111111',
        }),
      },
      defaultEnv
    );

    expect(res.status).toBe(401);
    expect(cache.invalidateOrganization).not.toHaveBeenCalled();
    expect(getUserConnectionDO).not.toHaveBeenCalled();
  });

  it.each(['wrong-secretxxx', 'wrong'])(
    'rejects invalidation with an incorrect internal secret: %s',
    async secret => {
      const cache = { invalidateOrganization: vi.fn(async () => undefined) };
      vi.mocked(getSessionAccessCacheDO).mockReturnValue(
        cache as unknown as ReturnType<typeof getSessionAccessCacheDO>
      );

      const res = await app.request(
        '/internal/session-access/invalidate',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Internal-Secret': secret,
          },
          body: JSON.stringify({
            kiloUserId: 'usr_removed',
            organizationId: '11111111-1111-4111-8111-111111111111',
          }),
        },
        defaultEnv
      );

      expect(res.status).toBe(401);
      expect(getSessionAccessCacheDO).not.toHaveBeenCalled();
      expect(cache.invalidateOrganization).not.toHaveBeenCalled();
      expect(getUserConnectionDO).not.toHaveBeenCalled();
    }
  );

  it('invalidates cached access for the removed organization member', async () => {
    const cache = { invalidateOrganization: vi.fn(async () => undefined) };
    vi.mocked(getSessionAccessCacheDO).mockReturnValue(
      cache as unknown as ReturnType<typeof getSessionAccessCacheDO>
    );
    vi.mocked(getUserConnectionDO).mockReturnValue({
      closeViewerSockets: vi.fn(async () => 0),
    } as unknown as ReturnType<typeof getUserConnectionDO>);

    const res = await app.request(
      '/internal/session-access/invalidate',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${await invalidateBearer()}`,
        },
        body: JSON.stringify({
          kiloUserId: 'usr_removed',
          organizationId: '11111111-1111-4111-8111-111111111111',
        }),
      },
      defaultEnv
    );

    expect(res.status).toBe(204);
    expect(getSessionAccessCacheDO).toHaveBeenCalledWith(defaultEnv, {
      kiloUserId: 'usr_removed',
    });
    expect(cache.invalidateOrganization).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111'
    );
  });

  it.each([{ allSessions: undefined }, { allSessions: true }] as const)(
    'refuses a viewer that reconnects during revocation (allSessions=$allSessions)',
    async ({ allSessions }) => {
      const organizationId = '11111111-1111-4111-8111-111111111111';
      const childOrganizationId = '22222222-2222-4222-8222-222222222222';
      const cachedOrganizationId = allSessions ? childOrganizationId : organizationId;
      const sessionId = 'ses_12345678901234567890123456';
      let cached = true;
      let epoch = 0;
      const cache = {
        async getAccess() {
          return cached
            ? { sessionId, organizationId: cachedOrganizationId, cloudAgentSessionScopeId: null }
            : null;
        },
        async getAccessWithEpoch() {
          return { access: await this.getAccess(), epoch };
        },
        invalidateOrganization: vi.fn(async (id: string) => {
          await Promise.resolve();
          epoch += 1;
          if (id === cachedOrganizationId) cached = false;
        }),
        invalidateAll: vi.fn(async () => {
          await Promise.resolve();
          epoch += 1;
          cached = false;
        }),
      };
      vi.mocked(getSessionAccessCacheDO).mockReturnValue(
        cache as unknown as ReturnType<typeof getSessionAccessCacheDO>
      );
      const env = defaultEnv;
      let resumed: AccessibleKiloSession | null | undefined;
      const closeViewerSockets = vi.fn(async () => {
        resumed = await resolveAccessibleKiloSession(env as unknown as Env, {
          kiloUserId: 'usr_removed',
          kiloSessionId: sessionId,
        });
        return 1;
      });
      vi.mocked(getUserConnectionDO).mockReturnValue({
        closeViewerSockets,
      } as unknown as ReturnType<typeof getUserConnectionDO>);
      const where = vi.fn((_condition: SQL | undefined) => {
        throw new Error('Postgres unavailable');
      });
      const update = vi.fn(() => ({ set: () => ({ where }) }));
      const { db } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue({ ...db, update } as unknown as ReturnType<
        typeof getWorkerDb
      >);

      const res = await app.request(
        '/internal/session-access/invalidate',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${await invalidateBearer()}`,
          },
          body: JSON.stringify({
            kiloUserId: 'usr_removed',
            organizationId,
            allSessions,
          }),
        },
        env
      );

      expect(res.status).toBe(204);
      expect(resumed).toBeNull();
      expect(closeViewerSockets).toHaveBeenCalledBefore(update);
      const condition = where.mock.calls[0]?.[0];
      if (!condition) throw new Error('Expected a roster cleanup predicate');
      expect(new PgDialect().sqlToQuery(condition).params).toEqual(
        allSessions
          ? ['usr_removed', organizationId, organizationId]
          : ['usr_removed', organizationId]
      );
      if (allSessions) {
        expect(cache.invalidateAll).toHaveBeenCalledOnce();
        expect(cache.invalidateOrganization).not.toHaveBeenCalled();
      } else {
        expect(cache.invalidateOrganization).toHaveBeenCalledWith(organizationId);
        expect(cache.invalidateAll).not.toHaveBeenCalled();
      }
    }
  );
});

describe('internal-secret middleware', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('protects the session export route with the shared internal-secret middleware', async () => {
    const res = await app.request(
      '/internal/session/ses_12345678901234567890123456/export',
      { method: 'GET' },
      defaultEnv
    );

    expect(res.status).toBe(401);
  });

  it('returns 503 when STS cannot resolve the internal secret', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const suppliedSecret = 'caller-supplied-secret';

    const res = await app.request(
      '/internal/session/ses_12345678901234567890123456/export',
      {
        method: 'GET',
        headers: {
          'X-Internal-Secret': suppliedSecret,
        },
      },
      {
        ...defaultEnv,
        STS: { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) },
      }
    );

    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body).toEqual({ success: false, error: 'Service temporarily unavailable' });
    expect(JSON.stringify(body)).not.toContain('STS denied');
    expect(JSON.stringify(body)).not.toContain(suppliedSecret);
    expect(error).toHaveBeenCalledWith(
      'Auth infrastructure failure',
      expect.objectContaining({
        operation: 'internal-api-secret-get',
        errorClass: 'SecretUnavailableError',
      })
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain(suppliedSecret);
    error.mockRestore();
  });
});

describe('public session route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns 404 for malformed share tokens', async () => {
    const content = await app.request('/session/not-a-jwt', {}, defaultEnv);
    const metadata = await app.request('/session/not-a-jwt/metadata', {}, defaultEnv);
    expect(content.status).toBe(404);
    expect(metadata.status).toBe(404);
  });

  it('returns 404 when the token generation is not found', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    selectResult.mockResolvedValueOnce([]);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId: '11111111-1111-4111-8111-111111111111',
    });

    const res = await app.request(`/session/${encodeURIComponent(token)}`, {}, defaultEnv);

    expect(res.status).toBe(404);
  });

  it('returns a matching shared snapshot at the token boundary with no-store caching', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const now = new Date('2026-08-19T10:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const token = await signSessionShareToken(
        defaultEnv,
        {
          sessionId: 'ses_12345678901234567890123456',
          publicId: '11111111-1111-4111-8111-111111111111',
        },
        { now: () => now }
      );
      selectResult.mockResolvedValueOnce([
        {
          sessionId: 'ses_12345678901234567890123456',
          kiloUserId: 'usr_123',
          title: 'Shared title',
          ownerName: 'Shared owner',
        },
      ]);

      const stub = {
        getSharedSessionStream: vi.fn(async () => new Response('{"ok":true}').body!),
      };
      vi.mocked(getSessionIngestDO).mockReturnValue(
        stub as unknown as ReturnType<typeof getSessionIngestDO>
      );

      const res = await app.request(`/session/${encodeURIComponent(token)}`, {}, defaultEnv);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toBe('{"ok":true}');
      expect(stub.getSharedSessionStream).toHaveBeenCalledWith({
        publicId: '11111111-1111-4111-8111-111111111111',
        ingestedBeforeMs: now.getTime(),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns shared metadata with a streamed snapshot from one lookup when requested', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const publicId = '123e4567-e89b-12d3-a456-426614174000';
    selectResult.mockResolvedValueOnce([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        title: 'Shared title',
        ownerName: 'Shared owner',
        gitUrl: 'https://github.com/owner/repo',
        gitBranch: 'main',
        createdAt: '2026-08-19T17:00:00.000Z',
      },
    ]);
    const stub = {
      getSharedSessionStream: vi.fn(
        async () => new Response('{"info":{"id":"ses_1"},"messages":[]}').body!
      ),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(stub as never);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId,
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}?include_metadata=1`,
      {},
      defaultEnv
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      metadata: {
        success: true,
        title: 'Shared title',
        owner_name: 'Shared owner',
        git_url: 'https://github.com/owner/repo',
        git_branch: 'main',
        created_at: '2026-08-19T17:00:00.000Z',
      },
      snapshot: { info: { id: 'ses_1' }, messages: [] },
    });
    expect(selectResult).toHaveBeenCalledTimes(1);
  });

  it('keeps metadata when reading a pre-cutover snapshot stream fails', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const publicId = '123e4567-e89b-12d3-a456-426614174000';
    selectResult.mockResolvedValueOnce([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        title: 'Shared title',
        ownerName: 'Shared owner',
        gitUrl: 'https://github.com/owner/repo',
        gitBranch: 'main',
        createdAt: '2026-08-19T17:00:00.000Z',
      },
    ]);
    const stub = {
      getSharedSessionStream: vi.fn(async () => {
        throw new Error('DO stream unavailable');
      }),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(stub as never);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId,
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}?include_metadata=1`,
      {},
      defaultEnv
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      success: false,
      error: 'transcript_unavailable',
      reason: 'read_failed',
      metadata: {
        success: true,
        title: 'Shared title',
        owner_name: 'Shared owner',
        git_url: 'https://github.com/owner/repo',
        git_branch: 'main',
        created_at: '2026-08-19T17:00:00.000Z',
      },
    });
    expect(selectResult).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for a superseded capability and serves the current generation', async () => {
    const { db, selectResult, selectCondition } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const now = new Date('2026-08-19T10:00:00.000Z');
    const sessionId = 'ses_12345678901234567890123456';
    const previousPublicId = '11111111-1111-4111-8111-111111111111';
    const currentPublicId = '22222222-2222-4222-8222-222222222222';
    const currentRow = {
      sessionId,
      kiloUserId: 'usr_123',
      title: 'Shared title',
      ownerName: 'Shared owner',
      gitUrl: null,
      gitBranch: null,
      createdAt: '2026-08-19T10:00:00.000Z',
    };

    selectResult.mockImplementation(async () => {
      const condition = selectCondition();
      if (!(condition instanceof SQL)) throw new Error('Expected a resolution predicate');
      const params = new PgDialect().sqlToQuery(condition).params;
      return params[1] === currentPublicId ? [currentRow] : [];
    });

    const stub = {
      getSharedSessionStream: vi.fn(async () => new Response('{"ok":true}').body!),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      stub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const previousToken = await signSessionShareToken(
      defaultEnv,
      { sessionId, publicId: previousPublicId },
      { now: () => now }
    );
    const currentToken = await signSessionShareToken(
      defaultEnv,
      { sessionId, publicId: currentPublicId },
      { now: () => new Date(now.getTime() + 1000) }
    );

    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const previous = await app.request(
        `/session/${encodeURIComponent(previousToken)}`,
        {},
        defaultEnv
      );
      const current = await app.request(
        `/session/${encodeURIComponent(currentToken)}`,
        {},
        defaultEnv
      );
      const previousMetadata = await app.request(
        `/session/${encodeURIComponent(previousToken)}/metadata`,
        {},
        defaultEnv
      );
      const currentMetadata = await app.request(
        `/session/${encodeURIComponent(currentToken)}/metadata`,
        {},
        defaultEnv
      );

      expect(previous.status).toBe(404);
      expect(current.status).toBe(200);
      expect(await current.text()).toBe('{"ok":true}');
      expect(previousMetadata.status).toBe(404);
      expect(currentMetadata.status).toBe(200);
      expect(stub.getSharedSessionStream).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns 404 for an expired capability on both content and metadata endpoints', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const now = new Date('2026-08-19T10:00:00.000Z');
    const token = await signSessionShareToken(
      defaultEnv,
      {
        sessionId: 'ses_12345678901234567890123456',
        publicId: '11111111-1111-4111-8111-111111111111',
      },
      { now: () => now }
    );
    const afterExpiry = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000);
    selectResult.mockResolvedValue([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        title: 'Shared title',
        ownerName: 'Shared owner',
        createdAt: '2026-08-19T10:00:00.000Z',
      },
    ]);
    const stub = {
      getSharedSessionStream: vi.fn(),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      stub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    vi.useFakeTimers();
    vi.setSystemTime(afterExpiry);
    try {
      const content = await app.request(`/session/${encodeURIComponent(token)}`, {}, defaultEnv);
      const metadata = await app.request(
        `/session/${encodeURIComponent(token)}/metadata`,
        {},
        defaultEnv
      );

      expect(content.status).toBe(404);
      expect(metadata.status).toBe(404);
      expect(stub.getSharedSessionStream).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves original links as permanent live shares until revoked or replaced', async () => {
    const { db, selectResult, selectCondition } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    selectResult.mockResolvedValue([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        title: 'Shared title',
        createdAt: '2026-08-19T10:00:00.000Z',
      },
    ]);
    const stub = {
      getLiveSharedSessionStream: vi.fn(
        async () => new Response('{"messages":["later message"]}').body!
      ),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(stub as never);
    const legacyToken = await new SignJWT({
      version: 1,
      sub: 'ses_12345678901234567890123456',
      jti: '11111111-1111-4111-8111-111111111111',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('kilo-session-ingest')
      .setAudience('kilo-session-share')
      .setIssuedAt(1)
      .sign(new TextEncoder().encode('session-share-secret-for-tests-32-bytes'));
    const path = `/session/${encodeURIComponent(legacyToken)}`;
    const content = await app.request(path, {}, defaultEnv);
    expect(content.status).toBe(200);
    expect(await content.json()).toEqual({ messages: ['later message'] });
    expect((await app.request(`${path}/metadata`, {}, defaultEnv)).status).toBe(200);
    const condition = selectCondition();
    if (!(condition instanceof SQL)) throw new Error('Expected generation condition');
    expect(new PgDialect().sqlToQuery(condition).params).toContain(
      '11111111-1111-4111-8111-111111111111'
    );
    selectResult.mockResolvedValue([]);
    expect((await app.request(path, {}, defaultEnv)).status).toBe(404);
    expect((await app.request(`${path}/metadata`, {}, defaultEnv)).status).toBe(404);
    expect(stub.getLiveSharedSessionStream).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'serves a new permanent link with include_new_messages=%s',
    async include_new_messages => {
      const { db, selectResult } = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      selectResult.mockResolvedValue([
        {
          sessionId: 'ses_12345678901234567890123456',
          kiloUserId: 'usr_123',
        },
      ]);
      const stub = {
        getLiveSharedSessionStream: vi.fn(async () => new Response('{"mode":"live"}').body!),
        getSharedSessionStream: vi.fn(async () => new Response('{"mode":"snapshot"}').body!),
      };
      vi.mocked(getSessionIngestDO).mockReturnValue(stub as never);
      const sharedAt = new Date('2020-01-01T00:00:00.000Z');
      const token = await signSessionShareToken(
        defaultEnv,
        {
          sessionId: 'ses_12345678901234567890123456',
          publicId: '11111111-1111-4111-8111-111111111111',
          duration: 'forever',
          include_new_messages,
        },
        { now: () => sharedAt }
      );
      const response = await app.request(`/session/${encodeURIComponent(token)}`, {}, defaultEnv);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ mode: include_new_messages ? 'live' : 'snapshot' });
      if (include_new_messages) {
        expect(stub.getSharedSessionStream).not.toHaveBeenCalled();
      } else {
        expect(stub.getLiveSharedSessionStream).not.toHaveBeenCalled();
        expect(stub.getSharedSessionStream).toHaveBeenCalledWith({
          publicId: '11111111-1111-4111-8111-111111111111',
          ingestedBeforeMs: sharedAt.getTime(),
        });
      }
    }
  );

  it('returns 404 for a revoked capability on both content and metadata endpoints', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    selectResult.mockResolvedValue([]);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId: '11111111-1111-4111-8111-111111111111',
    });
    const stub = {
      getSharedSessionStream: vi.fn(),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(
      stub as unknown as ReturnType<typeof getSessionIngestDO>
    );

    const content = await app.request(`/session/${encodeURIComponent(token)}`, {}, defaultEnv);
    const metadata = await app.request(
      `/session/${encodeURIComponent(token)}/metadata`,
      {},
      defaultEnv
    );

    expect(content.status).toBe(404);
    expect(metadata.status).toBe(404);
    expect(stub.getSharedSessionStream).not.toHaveBeenCalled();
  });

  it('serializes created_at as UTC ISO at the HTTP boundary', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId: '11111111-1111-4111-8111-111111111111',
    });
    selectResult.mockResolvedValueOnce([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        title: 'Shared title',
        ownerName: 'Shared owner',
        gitUrl: 'https://github.com/owner/repo',
        gitBranch: 'main',
        createdAt: '2026-08-19 19:28:42.33099+00',
      },
    ]);

    const res = await app.request(`/session/${encodeURIComponent(token)}/metadata`, {}, defaultEnv);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      title: 'Shared title',
      owner_name: 'Shared owner',
      git_url: 'https://github.com/owner/repo',
      git_branch: 'main',
      created_at: '2026-08-19T19:28:42.330Z',
    });
  });

  it('returns shared metadata with no-store caching', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId: '11111111-1111-4111-8111-111111111111',
    });
    selectResult.mockResolvedValueOnce([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        title: 'Shared title',
        ownerName: 'Shared owner',
        gitUrl: 'https://github.com/owner/repo',
        gitBranch: 'main',
        createdAt: '2026-08-19T10:00:00.000Z',
      },
    ]);

    const res = await app.request(`/session/${encodeURIComponent(token)}/metadata`, {}, defaultEnv);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      success: true,
      title: 'Shared title',
      owner_name: 'Shared owner',
      git_url: 'https://github.com/owner/repo',
      git_branch: 'main',
      created_at: '2026-08-19T10:00:00.000Z',
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('serves a frozen hosted share up to its publication after a rename', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const publicId = '11111111-1111-4111-8111-111111111111';
    const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    // Session Sync answers the live state and the entities. The session entity is committed after
    // publication by a rename, so a revision filter drops it and the transcript needs the frozen
    // header from the share itself.
    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === `/v1/sessions/${sessionId}`) {
          return Response.json({
            version: 1,
            sessionID: sessionId,
            deleted: false,
            position: 2,
            revision: 6,
          });
        }
        if (url.pathname === `/v1/sessions/${sessionId}/entities`) {
          return Response.json({
            version: 1,
            sessionID: sessionId,
            revision: 6,
            position: 2,
            next: null,
            entities: [
              {
                kind: 'session',
                id: sessionId,
                revision: 6,
                value: {
                  id: sessionId,
                  origin: { directory: '/workspace' },
                  title: 'Renamed after publish',
                  time: { created: 1, updated: 2 },
                },
              },
              {
                kind: 'message',
                id: 'msg_published',
                revision: 4,
                value: {
                  seq: 0,
                  message: {
                    id: 'msg_published',
                    type: 'user',
                    time: { created: 10 },
                    text: 'published',
                  },
                },
              },
              {
                kind: 'message-part',
                id: 'msg_published/0',
                revision: 4,
                value: {
                  messageID: 'msg_published',
                  ordinal: 0,
                  position: 1,
                  part: { type: 'text', text: 'published' },
                },
              },
            ],
          });
        }
        return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      },
    } as unknown as Fetcher;
    const env = { ...defaultEnv, SESSION_SYNC: binding };
    const sharedRow = {
      sessionId,
      kiloUserId: 'usr_123',
      organizationId: null,
      cloudAgentSessionId,
      ownerName: 'Shared owner',
      createdAt: '2026-08-19T09:00:00.000Z',
    };
    const token = await signSessionShareToken(defaultEnv, {
      sessionId,
      publicId,
      include_new_messages: false,
      syncRevision: 4,
      nativePublication: true,
      frozenTitle: 'Published title',
    });
    const path = `/session/${encodeURIComponent(token)}`;

    const contentDb = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(contentDb.db as never);
    contentDb.selectResult
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sharedRow])
      .mockResolvedValueOnce([]);
    const content = await app.request(path, {}, env);
    expect(content.status).toBe(200);
    const body = (await content.json()) as {
      info: Record<string, unknown>;
      messages: { info: { id: string } }[];
    };
    expect(body.info).toEqual({ id: sessionId });
    expect(body.messages.map(message => message.info.id)).toEqual(['msg_published']);
    expect(JSON.stringify(body)).not.toContain('Renamed after publish');

    const metadataDb = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(metadataDb.db as never);
    metadataDb.selectResult
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sharedRow])
      .mockResolvedValueOnce([]);
    const metadata = await app.request(`${path}/metadata`, {}, env);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      success: true,
      title: 'Published title',
      owner_name: 'Shared owner',
    });
  });

  it.each([
    [
      'worktree',
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
    [
      'code-review session',
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/bot-code-review-33c8c114-791f-463c-9f7f-fe74b284cfcf/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
  ])(
    'redacts private %s workspace directory on direct GET /session/:shareToken?include_metadata=1',
    async (_kind, privateDir) => {
      const sessionId = 'ses_12345678901234567890123456';
      const publicId = '11111111-1111-4111-8111-111111111111';
      const cloudAgentSessionId = 'agent_420ae020-e3c4-4e67-878b-66672c3d997e';
      const binding = {
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(String(input instanceof Request ? input.url : input));
          if (url.pathname === `/v1/sessions/${sessionId}`) {
            return Response.json({
              version: 1,
              sessionID: sessionId,
              deleted: false,
              position: 2,
              revision: 4,
            });
          }
          if (url.pathname === `/v1/sessions/${sessionId}/entities`) {
            return Response.json({
              version: 1,
              sessionID: sessionId,
              revision: 4,
              position: 2,
              next: null,
              entities: [
                {
                  kind: 'session',
                  id: sessionId,
                  revision: 1,
                  value: {
                    id: sessionId,
                    origin: { directory: privateDir },
                    title: 'Hosted chat',
                    time: { created: 1, updated: 2 },
                  },
                },
                {
                  kind: 'message',
                  id: 'msg_1',
                  revision: 2,
                  value: {
                    seq: 0,
                    message: {
                      id: 'msg_1',
                      type: 'assistant',
                      time: { created: 10 },
                      content: [{ type: 'text', text: `Edited ${privateDir}/src/app.ts` }],
                    },
                  },
                },
              ],
            });
          }
          return Response.json({ error: { code: 'not_found' } }, { status: 404 });
        },
      } as unknown as Fetcher;
      const env = { ...defaultEnv, SESSION_SYNC: binding };
      const sharedRow = {
        sessionId,
        kiloUserId: 'usr_123',
        organizationId: null,
        cloudAgentSessionId,
        title: `Inspect ${privateDir}/src/app.ts`,
        ownerName: 'Shared owner',
        createdAt: '2026-08-19T09:00:00.000Z',
      };
      const token = await signSessionShareToken(defaultEnv, {
        sessionId,
        publicId,
        include_new_messages: true,
        nativePublication: true,
      });

      const contentDb = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(contentDb.db as never);
      contentDb.selectResult
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([sharedRow])
        .mockResolvedValueOnce([]);

      const response = await app.request(
        `/session/${encodeURIComponent(token)}?include_metadata=1`,
        {},
        env
      );
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(raw).not.toContain(privateDir);
      expect(raw).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
      expect(raw).not.toContain('oauth-google-1234');
      expect(raw).not.toContain('bot-code-review-');
      expect(raw).toContain('/cloud-agent/workspace/src/app.ts');
      const parsed = JSON.parse(raw) as {
        snapshot: {
          messages: Array<{ info: { path?: { cwd: string; root: string } } }>;
        };
      };
      expect(parsed.snapshot.messages[0]?.info.path).toEqual({
        cwd: '/cloud-agent/workspace',
        root: '/cloud-agent/workspace',
      });

      const metaDb = makeDbFakes();
      vi.mocked(getWorkerDb).mockReturnValue(metaDb.db as never);
      metaDb.selectResult
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([sharedRow])
        .mockResolvedValueOnce([]);
      const metaRes = await app.request(`/session/${encodeURIComponent(token)}/metadata`, {}, env);
      expect(metaRes.status).toBe(200);
      const metaBody = (await metaRes.json()) as { title: string | null };
      expect(metaBody.title).toBe('Inspect /cloud-agent/workspace/src/app.ts');
    }
  );

  it('serves a pre-cutover frozen hosted share from its captured ingest snapshot', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const publicId = '11111111-1111-4111-8111-111111111111';
    selectResult.mockResolvedValueOnce([legacyShareRow()]);
    const stub = {
      getSharedSessionStream: vi.fn(async () => new Response('{"mode":"legacy-snapshot"}').body!),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(stub as never);
    // A frozen token without a publication revision predates the Session Sync cutover.
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId,
      include_new_messages: false,
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}`,
      {},
      {
        ...defaultEnv,
        SESSION_SYNC: { fetch: async () => Response.json({}) } as unknown as Fetcher,
      }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ mode: 'legacy-snapshot' });
    expect(stub.getSharedSessionStream).toHaveBeenCalledWith({
      publicId,
      ingestedBeforeMs: expect.any(Number),
    });
  });

  it('serves a pre-cutover live hosted share from the ingest live stream', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const publicId = '11111111-1111-4111-8111-111111111111';
    selectResult.mockResolvedValueOnce([legacyShareRow()]);
    const stub = {
      getLiveSharedSessionStream: vi.fn(async () => new Response('{"mode":"legacy-live"}').body!),
    };
    vi.mocked(getSessionIngestDO).mockReturnValue(stub as never);
    const binding = {
      fetch: vi.fn(async () => Response.json({}, { status: 500 })),
    } as unknown as Fetcher;
    // A live link minted before the cutover carries no native marker.
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId,
      include_new_messages: true,
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}`,
      {},
      { ...defaultEnv, SESSION_SYNC: binding }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ mode: 'legacy-live' });
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  it('returns 404 for a backfilled share row without the native marker on both endpoints', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    // The legacy query finds nothing; a share row would exist for this public id.
    selectResult.mockResolvedValue([]);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId: '11111111-1111-4111-8111-111111111111',
      include_new_messages: false,
    });
    const path = `/session/${encodeURIComponent(token)}`;

    expect((await app.request(path, {}, defaultEnv)).status).toBe(404);
    expect((await app.request(`${path}/metadata`, {}, defaultEnv)).status).toBe(404);
  });

  it('serves no public metadata or content once a native share row is revoked', async () => {
    const { db, selectResult, selectCondition } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    // Both the legacy resolver and the share table return no live row: the generation was revoked.
    selectResult.mockResolvedValue([]);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId: '11111111-1111-4111-8111-111111111111',
      include_new_messages: true,
      nativePublication: true,
    });
    const path = `/session/${encodeURIComponent(token)}`;

    const metadata = await app.request(`${path}/metadata`, {}, defaultEnv);
    expect(metadata.status).toBe(404);
    expect(await metadata.json()).toEqual({ success: false, error: 'session_not_found' });
    expect((await app.request(path, {}, defaultEnv)).status).toBe(404);
    // The mounted public route resolves a native token through the share table, where a revoked
    // generation has no live row.
    const condition = selectCondition();
    if (!(condition instanceof SQL)) throw new Error('Expected a share-row predicate');
    expect(new PgDialect().sqlToQuery(condition).sql).toContain('revoked_at');
  });

  it('answers a share-table database failure as an unavailable lookup without logging it', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const leaked = new Error('password=share-secret user=usr_123 session=ses_123');
    selectResult.mockResolvedValueOnce([]).mockRejectedValueOnce(leaked);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const token = await signSessionShareToken(defaultEnv, {
        sessionId: 'ses_12345678901234567890123456',
        publicId: '11111111-1111-4111-8111-111111111111',
        include_new_messages: false,
        nativePublication: true,
      });

      const response = await app.request(`/session/${encodeURIComponent(token)}`, {}, defaultEnv);

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        success: false,
        error: 'share_lookup_unavailable',
      });
      const logged = warn.mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).toContain('share_lookup_unavailable');
      expect(logged).not.toContain('password=');
      expect(logged).not.toContain('usr_123');
    } finally {
      warn.mockRestore();
    }
  });

  it('fails closed when Session Sync cannot serve a native hosted share', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const publicId = '11111111-1111-4111-8111-111111111111';
    selectResult.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        organizationId: null,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        ownerName: 'Shared owner',
        createdAt: '2026-08-19T09:00:00.000Z',
      },
    ]);
    const binding = {
      fetch: async () => Response.json({ error: { code: 'unavailable' } }, { status: 500 }),
    } as unknown as Fetcher;
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId,
      include_new_messages: false,
      syncRevision: 4,
      nativePublication: true,
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}`,
      {},
      { ...defaultEnv, SESSION_SYNC: binding }
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      success: false,
      error: 'transcript_unavailable',
      reason: 'read_failed',
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('returns shared metadata with a hosted snapshot when requested', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const publicId = '123e4567-e89b-12d3-a456-426614174000';
    const cloudAgentSessionId = 'workspace_test_hosted_share';
    const binding = {
      fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname === `/v1/sessions/${sessionId}`) {
          return Response.json({
            version: 1,
            sessionID: sessionId,
            deleted: false,
            position: 2,
            revision: 4,
          });
        }
        if (url.pathname === `/v1/sessions/${sessionId}/entities`) {
          return Response.json({
            version: 1,
            sessionID: sessionId,
            revision: 4,
            position: 2,
            next: null,
            entities: [
              {
                kind: 'session',
                id: sessionId,
                revision: 4,
                value: {
                  id: sessionId,
                  origin: { directory: '/workspace' },
                  title: 'Published title',
                  time: { created: 1, updated: 2 },
                },
              },
              {
                kind: 'message',
                id: 'msg_published',
                revision: 4,
                value: {
                  seq: 0,
                  message: {
                    id: 'msg_published',
                    type: 'user',
                    time: { created: 10 },
                    text: 'published',
                  },
                },
              },
              {
                kind: 'message-part',
                id: 'msg_published/0',
                revision: 4,
                value: {
                  messageID: 'msg_published',
                  ordinal: 0,
                  position: 1,
                  part: { type: 'text', text: 'published' },
                },
              },
            ],
          });
        }
        return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      },
    } as unknown as Fetcher;
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const sharedRow = {
      sessionId,
      kiloUserId: 'usr_123',
      organizationId: null,
      cloudAgentSessionId,
      ownerName: 'Shared owner',
      createdAt: '2026-08-19T09:00:00.000Z',
    };
    selectResult
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sharedRow])
      .mockResolvedValueOnce([]);
    const token = await signSessionShareToken(defaultEnv, {
      sessionId,
      publicId,
      include_new_messages: false,
      syncRevision: 4,
      nativePublication: true,
      frozenTitle: 'Published title',
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}?include_metadata=1`,
      {},
      { ...defaultEnv, SESSION_SYNC: binding }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as {
      metadata: Record<string, unknown>;
      snapshot: { info: Record<string, unknown>; messages: { info: { id: string } }[] };
    };
    expect(body.metadata).toEqual({
      success: true,
      title: 'Published title',
      owner_name: 'Shared owner',
      git_url: null,
      git_branch: null,
      created_at: '2026-08-19T09:00:00.000Z',
    });
    expect(body.snapshot.info).toEqual({ id: sessionId });
    expect(body.snapshot.messages.map(message => message.info.id)).toEqual(['msg_published']);
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('returns shared metadata alongside an unavailable hosted transcript when requested', async () => {
    const { db, selectResult } = makeDbFakes();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const publicId = '123e4567-e89b-12d3-a456-426614174000';
    selectResult.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        sessionId: 'ses_12345678901234567890123456',
        kiloUserId: 'usr_123',
        organizationId: null,
        cloudAgentSessionId: 'workspace_test_hosted_share',
        ownerName: 'Shared owner',
        createdAt: '2026-08-19T09:00:00.000Z',
      },
    ]);
    const binding = {
      fetch: async () => Response.json({ error: { code: 'unavailable' } }, { status: 500 }),
    } as unknown as Fetcher;
    const token = await signSessionShareToken(defaultEnv, {
      sessionId: 'ses_12345678901234567890123456',
      publicId,
      include_new_messages: false,
      syncRevision: 4,
      nativePublication: true,
      frozenTitle: 'Published title',
    });

    const response = await app.request(
      `/session/${encodeURIComponent(token)}?include_metadata=1`,
      {},
      { ...defaultEnv, SESSION_SYNC: binding }
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      success: false,
      error: 'transcript_unavailable',
      reason: 'read_failed',
      metadata: {
        success: true,
        title: 'Published title',
        owner_name: 'Shared owner',
        git_url: null,
        git_branch: null,
        created_at: '2026-08-19T09:00:00.000Z',
      },
    });
    expect(getSessionIngestDO).not.toHaveBeenCalled();
  });
});

describe('scheduled session erase sweep', () => {
  const ownerId = 'usr_sweep_owner';
  const sessionId = 'ses_sweep_session';

  function eraseError(): Error {
    return Object.assign(new Error(`erase failed for ${ownerId} / ${sessionId}`), {
      kiloUserId: ownerId,
      sessionId,
    });
  }

  function makeDistinctSelect(users: string[]) {
    const selectDistinct = {
      from: vi.fn(() => selectDistinct),
      where: vi.fn(() => selectDistinct),
      orderBy: vi.fn(async () => users.map(kiloUserId => ({ kiloUserId }))),
    };
    return selectDistinct;
  }

  function makeSweepDb(dueRows: { kiloUserId: string; sessionId: string }[]) {
    const remaining = dueRows.map(row => ({
      ...row,
      rootSessionId: `root_${row.sessionId}`,
    }));
    const dialect = new PgDialect();
    let excludedUsers = new Set<string>();
    let userEq: string | undefined;
    let rootCursor: string | undefined;
    let sessionCursor: string | undefined;
    let queryLimit = 0;
    let scannedRows = 0;

    const select = {
      from: vi.fn((table: unknown) => {
        if (table === cli_session_retirements) return select;
        return {
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({ limit: vi.fn(async () => []) })),
          })),
        };
      }),
      where: vi.fn((condition: SQL | undefined) => {
        excludedUsers = new Set();
        userEq = undefined;
        rootCursor = undefined;
        sessionCursor = undefined;
        if (!condition) return select;
        const { sql, params } = dialect.sqlToQuery(condition);
        const strings = params.filter((p): p is string => typeof p === 'string');
        if (sql.includes('"kilo_user_id" =')) {
          userEq = strings.find(p => p.startsWith('usr_'));
        } else {
          excludedUsers = new Set(strings.filter(p => p.startsWith('usr_')));
        }
        if (sql.includes('"erase_root_session_id"')) {
          rootCursor = strings.find(p => p.startsWith('root_'));
        }
        if (sql.includes('"session_id"')) {
          sessionCursor = strings.find(p => p.startsWith('ses_'));
        }
        return select;
      }),
      orderBy: vi.fn(() => select),
      limit: vi.fn((limit: number) => {
        queryLimit = limit;
        return select;
      }),
      for: vi.fn(async () => {
        if (userEq !== undefined) {
          const batch = remaining
            .filter(row => row.kiloUserId === userEq)
            .filter(
              row =>
                rootCursor === undefined ||
                row.rootSessionId > rootCursor ||
                (row.rootSessionId === rootCursor &&
                  sessionCursor !== undefined &&
                  row.sessionId > sessionCursor)
            )
            .sort(
              (a, b) =>
                a.rootSessionId.localeCompare(b.rootSessionId) ||
                a.sessionId.localeCompare(b.sessionId)
            )
            .slice(0, queryLimit);
          scannedRows += batch.length;
          return batch.map(row => ({ ...row }));
        }
        const candidates = remaining.filter(row => !excludedUsers.has(row.kiloUserId));
        scannedRows += remaining.length;
        return candidates.slice(0, queryLimit).map(row => ({ ...row }));
      }),
    };

    const distinctSelect = {
      from: vi.fn(() => distinctSelect),
      where: vi.fn(() => distinctSelect),
      orderBy: vi.fn(async () => {
        scannedRows += remaining.length;
        return Array.from(new Set(remaining.map(row => row.kiloUserId)))
          .sort()
          .map(kiloUserId => ({ kiloUserId }));
      }),
    };

    const updates: {
      set: Record<string, unknown>;
      sql: string;
      params: unknown[];
    }[] = [];
    let pendingSet: Record<string, unknown> = {};
    const update = {
      set: vi.fn((values: Record<string, unknown>) => {
        pendingSet = values;
        return update;
      }),
      where: vi.fn(async (condition: SQL) => {
        const { sql, params } = dialect.sqlToQuery(condition);
        updates.push({ set: pendingSet, sql, params });
        const kiloUserId = params.find(
          (p): p is string => typeof p === 'string' && p.startsWith('usr_')
        );
        const erasedSessionIds = new Set(
          params.filter((p): p is string => typeof p === 'string' && p.startsWith('ses_'))
        );
        for (let index = remaining.length - 1; index >= 0; index--) {
          const row = remaining[index]!;
          if (row.kiloUserId === kiloUserId && erasedSessionIds.has(row.sessionId)) {
            remaining.splice(index, 1);
          }
        }
      }),
    };

    return {
      db: {
        select: vi.fn(() => select),
        selectDistinct: vi.fn(() => distinctSelect),
        update: vi.fn(() => update),
      } as unknown as ReturnType<typeof getWorkerDb>,
      update,
      updates,
      scannedRows: () => scannedRows,
    };
  }

  function mockSuccessfulClear(cleared: string[]) {
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getSessionAccessCacheDO>);
    vi.mocked(getSessionIngestDO).mockImplementation((_env, params) => {
      cleared.push(params.sessionId);
      return { clear: vi.fn(async () => undefined) } as unknown as ReturnType<
        typeof getSessionIngestDO
      >;
    });
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getUserConnectionDO>);
  }

  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queries due users only once for an empty erase sweep', async () => {
    const selectDistinct = vi.fn(() => makeDistinctSelect([]));
    vi.mocked(getWorkerDb).mockReturnValue({
      selectDistinct,
    } as unknown as ReturnType<typeof getWorkerDb>);

    await expect(
      drainSessionErases(defaultEnv as unknown as Env, 'scheduled_sweep', Date.now() + 20_000)
    ).resolves.toBe(true);

    expect(selectDistinct).toHaveBeenCalledTimes(1);
  });

  it('resolves and logs only the safe event when the pending query fails', async () => {
    vi.mocked(getWorkerDb).mockReturnValue({
      selectDistinct: vi.fn(() => {
        throw eraseError();
      }),
    } as unknown as ReturnType<typeof getWorkerDb>);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('session_erase_pending', {
      route: 'scheduled_sweep',
      reason: 'pending_query_failed',
    });
    // The hosted-delete sweep runs after the erase sweep and logs its own safe event.
    expect(log).toHaveBeenCalledWith(
      'hosted_delete_tombstone_pending',
      expect.objectContaining({ route: 'scheduled_replay_hosted_deletes' })
    );
    const logged = inspect(log.mock.calls, { depth: Infinity });
    expect(logged).not.toContain(ownerId);
    expect(logged).not.toContain(sessionId);
    expect(logged).not.toContain('erase failed for');
  });

  it('resolves, retries the row later and logs only the safe event when one erase fails', async () => {
    const rows = [{ kiloUserId: ownerId, sessionId, rootSessionId: sessionId }];
    const select = {
      from: vi.fn(() => select),
      where: vi.fn(() => select),
      orderBy: vi.fn(() => select),
      limit: vi.fn(() => select),
      for: vi.fn(async () => rows),
    };
    const update = { set: vi.fn(() => update), where: vi.fn(async () => undefined) };
    vi.mocked(getWorkerDb).mockReturnValue({
      select: vi.fn(() => select),
      selectDistinct: vi.fn(() => makeDistinctSelect([ownerId])),
      update: vi.fn(() => update),
    } as unknown as ReturnType<typeof getWorkerDb>);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => {
        throw eraseError();
      }),
    } as unknown as ReturnType<typeof getSessionAccessCacheDO>);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('session_erase_pending', {
      route: 'scheduled_sweep',
      reason: 'local_state_failed',
    });
    // The hosted-delete sweep runs after the erase sweep and logs its own safe event.
    expect(log).toHaveBeenCalledWith(
      'hosted_delete_tombstone_pending',
      expect.objectContaining({ route: 'scheduled_replay_hosted_deletes' })
    );
    const logged = inspect(log.mock.calls, { depth: Infinity });
    expect(logged).not.toContain(ownerId);
    expect(logged).not.toContain(sessionId);
    expect(logged).not.toContain('erase failed for');
    expect(update.set).toHaveBeenCalledWith({ erase_after: expect.any(String) });
  });

  it('resolves and logs only the safe event when the retry update fails', async () => {
    const rows = [{ kiloUserId: ownerId, sessionId }];
    const select = {
      from: vi.fn(() => select),
      where: vi.fn(() => select),
      orderBy: vi.fn(() => select),
      limit: vi.fn(() => select),
      for: vi.fn(async () => rows),
    };
    const update = {
      set: vi.fn(() => update),
      where: vi.fn(async () => {
        throw eraseError();
      }),
    };
    vi.mocked(getWorkerDb).mockReturnValue({
      select: vi.fn(() => select),
      selectDistinct: vi.fn(() => makeDistinctSelect([ownerId])),
      update: vi.fn(() => update),
    } as unknown as ReturnType<typeof getWorkerDb>);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getSessionAccessCacheDO>);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      clear: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getSessionIngestDO>);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getUserConnectionDO>);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('session_erase_pending', {
      route: 'scheduled_sweep',
      reason: 'sweep_failed',
    });
    // The hosted-delete sweep runs after the erase sweep and logs its own safe event.
    expect(log).toHaveBeenCalledWith(
      'hosted_delete_tombstone_pending',
      expect.objectContaining({ route: 'scheduled_replay_hosted_deletes' })
    );
    const logged = inspect(log.mock.calls, { depth: Infinity });
    expect(logged).not.toContain(ownerId);
    expect(logged).not.toContain(sessionId);
    expect(logged).not.toContain('erase failed for');
  });

  it('drains multiple due batches in one scheduled sweep', async () => {
    const dueRows = Array.from({ length: 12 }, (_, index) => ({
      kiloUserId: ownerId,
      sessionId: `ses_sweep_${String(index).padStart(2, '0')}`,
    }));
    const { db, update } = makeSweepDb(dueRows);
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const cleared: string[] = [];
    mockSuccessfulClear(cleared);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(cleared.sort()).toEqual(dueRows.map(row => row.sessionId).sort());
    expect(update.set).toHaveBeenCalledTimes(2);
    expect(update.set).toHaveBeenCalledWith({ erase_after: null });
  });

  it('batches a mixed success and failure outcome into at most two grouped updates', async () => {
    const succeededEarly = 'ses_sweep_00';
    const failed = 'ses_sweep_01';
    const succeededLate = 'ses_sweep_02';
    const dueRows = [succeededEarly, failed, succeededLate].map(sessionId => ({
      kiloUserId: ownerId,
      sessionId,
    }));
    const { db, update, updates } = makeSweepDb(dueRows);
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({
      remove: vi.fn(async (erasedSessionId: string) => {
        if (erasedSessionId === failed) throw eraseError();
      }),
    } as unknown as ReturnType<typeof getSessionAccessCacheDO>);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      clear: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getSessionIngestDO>);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      clearSession: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof getUserConnectionDO>);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(update.set).toHaveBeenCalledTimes(2);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.set).toEqual({ erase_after: null });
    expect(updates[1]!.set).toEqual({ erase_after: expect.any(String) });
    expect(updates[0]!.sql).toContain('"kilo_user_id" =');
    expect(updates[0]!.sql).toContain('"erase_after" is not null');
    expect(updates[1]!.sql).toContain('"kilo_user_id" =');
    expect(updates[1]!.sql).toContain('"erase_after" is not null');
    expect(
      updates[0]!.params
        .filter((p): p is string => typeof p === 'string' && p.startsWith('ses_'))
        .sort()
    ).toEqual([succeededEarly, succeededLate]);
    expect(
      updates[1]!.params.filter((p): p is string => typeof p === 'string' && p.startsWith('ses_'))
    ).toEqual([failed]);
  });

  it('erases other tenants before a backlogged user gets another round', async () => {
    const backlog = Array.from({ length: 12 }, (_, index) => ({
      kiloUserId: ownerId,
      sessionId: `ses_backlog_${String(index).padStart(2, '0')}`,
    }));
    const other = { kiloUserId: 'usr_other_tenant', sessionId: 'ses_other_tenant' };
    const { db } = makeSweepDb([...backlog, other]);
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const cleared: string[] = [];
    mockSuccessfulClear(cleared);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(cleared).toHaveLength(backlog.length + 1);
    const otherIndex = cleared.indexOf(other.sessionId);
    expect(otherIndex).toBeGreaterThanOrEqual(0);
    for (const deferred of backlog.slice(8)) {
      expect(otherIndex).toBeLessThan(cleared.indexOf(deferred.sessionId));
    }
  });

  it('drains a single-user backlog without re-scanning deferred rows', async () => {
    const dueRows = Array.from({ length: 40 }, (_, index) => ({
      kiloUserId: ownerId,
      sessionId: `ses_sweep_${String(index).padStart(2, '0')}`,
    }));
    const { db, scannedRows } = makeSweepDb(dueRows);
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const cleared: string[] = [];
    mockSuccessfulClear(cleared);

    await expect(
      worker.scheduled({} as ScheduledController, defaultEnv as unknown as Env)
    ).resolves.toBeUndefined();

    expect(cleared.sort()).toEqual(dueRows.map(row => row.sessionId).sort());
    // One distinct-user discovery scan plus one primary-key range batch per batch of rows.
    expect(scannedRows()).toBeLessThanOrEqual(
      dueRows.length + Math.ceil(dueRows.length / 8) * 9 + 8
    );
  });
});

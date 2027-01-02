import { STS_ISSUERS, STS_SESSION_INGEST_USER_DATA_EXPORT_READ } from '@kilocode/sts-contracts';
import {
  USER_DATA_EXPORT_SESSION_TRANSCRIPT_NOT_FOUND_ERROR,
  USER_DATA_EXPORT_SESSION_TRANSCRIPT_PATH,
} from '@kilocode/worker-utils';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSessionExportForDataExport } from '../services/session-export';
import { testSts } from '../sts-test-fixture';
import { userDataExportApi } from './user-data-export';

const mocks = vi.hoisted(() => ({
  getWorkerDb: vi.fn(),
  getSessionIngestDO: vi.fn(),
  readCommittedSessionRetirement: vi.fn(),
  resolveAccessibleKiloSession: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: mocks.getWorkerDb }));
vi.mock('../dos/SessionIngestDO', () => ({ getSessionIngestDO: mocks.getSessionIngestDO }));
vi.mock('../services/session-creation-fence', () => ({
  readCommittedSessionRetirement: mocks.readCommittedSessionRetirement,
}));
vi.mock('../services/session-access', () => ({
  resolveAccessibleKiloSession: mocks.resolveAccessibleKiloSession,
  verifyVerifiedKiloSessionAccess: vi.fn(),
}));

const fixture = {
  sessionId: 'ses_12345678901234567890123456',
  kiloUserId: 'usr_fixture',
  organizationId: '00000000-0000-4000-8000-000000000001',
};
const routeEnv = { STS_ENVIRONMENT: 'production', HYPERDRIVE: { connectionString: 'fixture' } };
const { scope } = STS_SESSION_INGEST_USER_DATA_EXPORT_READ;
const issuer = STS_ISSUERS.production;
const dialect = new PgDialect();
let signer: TestSigner;

type DbWhereCall = { where: SQL; limit: number };
const dbCalls: DbWhereCall[] = [];
type DbRow = {
  sessionId: string;
  version?: number;
  cloudAgentSessionId?: string | null;
  organizationId?: string | null;
};
let dbRows: DbRow[] = [];
let dbError: Error | null = null;

function installDbMock() {
  dbCalls.length = 0;
  mocks.getWorkerDb.mockImplementation(() => ({
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((where: SQL) => ({
          limit: vi.fn(async (limit: number) => {
            dbCalls.push({ where, limit });
            if (dbError) throw dbError;
            return dbRows;
          }),
        })),
      })),
    })),
  }));
}

function installDoStub(
  options: {
    deleted?: boolean;
    empty?: boolean;
    stream?: ReadableStream<Uint8Array> | null;
  } = {}
) {
  const stub = {
    isDeleted: vi.fn(async () => options.deleted ?? false),
    isEmpty: vi.fn(async () => options.empty ?? false),
    getStoredExportStream: vi.fn(async (readOptions?: { requireStoredItems?: boolean }) => {
      if (options.deleted) return { kind: 'deleted' as const };
      if (readOptions?.requireStoredItems && options.empty) return { kind: 'missing' as const };
      const stream =
        options.stream === undefined
          ? new Blob(['{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}']).stream()
          : options.stream;
      if (stream === null) return { kind: 'missing' as const };
      return { kind: 'ok' as const, stream };
    }),
  };
  mocks.getSessionIngestDO.mockReturnValue(stub);
  return stub;
}

function nativeSessionSyncBinding(
  options: { missing?: boolean; incompleteMessage?: boolean } = {}
): Fetcher {
  const entity = (kind: string, id: string, revision: number, value: unknown) => ({
    kind,
    id,
    revision,
    value,
  });
  return {
    fetch: async (input: RequestInfo | URL) => {
      const href = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      const url = new URL(href);
      if (options.missing) {
        return Response.json(
          { error: { code: 'session_not_found', message: 'not registered' } },
          { status: 404 }
        );
      }
      if (url.pathname === `/v1/sessions/${fixture.sessionId}`) {
        return Response.json({
          version: 1,
          sessionID: fixture.sessionId,
          deleted: false,
          position: 2,
          revision: 2,
        });
      }
      if (url.pathname === `/v1/sessions/${fixture.sessionId}/entities`) {
        return Response.json({
          version: 1,
          sessionID: fixture.sessionId,
          revision: 2,
          position: 2,
          next: null,
          entities: [
            entity('session', fixture.sessionId, 1, {
              id: fixture.sessionId,
              origin: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            }),
            entity('message', 'msg_native_1', 2, {
              seq: 0,
              message: {
                id: 'msg_native_1',
                type: 'user',
                time: { created: 10 },
                text: 'CANARY_TRANSCRIPT_PII',
              },
            }),
            entity('message-part', 'msg_native_1/0', 2, {
              messageID: 'msg_native_1',
              ordinal: 0,
              position: 1,
              part: { type: 'text', text: 'CANARY_TRANSCRIPT_PII' },
            }),
            ...(options.incompleteMessage
              ? [
                  entity('message', 'msg_native_pending', 2, {
                    seq: 1,
                    message: {
                      id: 'msg_native_pending',
                      type: 'assistant',
                      time: { created: 20 },
                    },
                    parts: { count: 1, through: 2 },
                  }),
                ]
              : []),
          ],
        });
      }
      return Response.json({ error: { code: 'not_found', message: 'not found' } }, { status: 404 });
    },
  } as unknown as Fetcher;
}

function nativeSessionSyncEnv(
  options: { missing?: boolean; incompleteMessage?: boolean } = {}
): typeof routeEnv {
  return {
    ...routeEnv,
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts({ NEXTAUTH_SECRET: 'next-auth-secret-for-tests-32-bytes' }),
    SESSION_SYNC: nativeSessionSyncBinding(options),
  } as unknown as typeof routeEnv;
}

let activeStub: ReturnType<typeof installDoStub>;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  vi.clearAllMocks();
  installDbMock();
  dbRows = [{ sessionId: fixture.sessionId }];
  dbError = null;
  mocks.readCommittedSessionRetirement.mockResolvedValue(false);
  activeStub = installDoStub();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    expect(url).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json(signer.jwks);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function readTranscript(
  workload = 'user-data-export',
  body: unknown = fixture,
  env: typeof routeEnv = routeEnv
) {
  const token = await signToken(
    signer,
    serviceClaims({ issuer, workload, audience: 'session-ingest', scope })
  );
  return userDataExportApi.request(
    '/internal/user-data-export/session-transcript',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env
  );
}

describe('user data export session transcript read', () => {
  it('pins the shared transcript route and not-found error contract', () => {
    expect(USER_DATA_EXPORT_SESSION_TRANSCRIPT_PATH).toBe(
      '/internal/user-data-export/session-transcript'
    );
    expect(USER_DATA_EXPORT_SESSION_TRANSCRIPT_NOT_FOUND_ERROR).toBe(
      'session_transcript_not_found'
    );
  });
  it('streams a transcript for the user-data-export workload only', async () => {
    const response = await readTranscript();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}');
    const query = dialect.sqlToQuery(dbCalls[0]!.where);
    expect(query.sql).toContain('"cli_sessions_v2"."session_id"');
    expect(query.sql).toContain('"cli_sessions_v2"."kilo_user_id"');
    expect(query.sql).toContain('"cli_sessions_v2"."organization_id"');
    expect(query.params).toEqual([fixture.sessionId, fixture.kiloUserId, fixture.organizationId]);
    expect(dbCalls[0]?.limit).toBe(1);
    expect(mocks.getWorkerDb).toHaveBeenCalledWith('fixture');
    expect(mocks.readCommittedSessionRetirement).toHaveBeenCalledWith(
      routeEnv,
      fixture.kiloUserId,
      fixture.sessionId
    );
    expect(mocks.getSessionIngestDO).toHaveBeenCalledWith(routeEnv, {
      kiloUserId: fixture.kiloUserId,
      sessionId: fixture.sessionId,
    });
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
    expect(activeStub.getStoredExportStream).toHaveBeenCalledWith({});
    expect(activeStub.isDeleted).not.toHaveBeenCalled();
    expect(activeStub.isEmpty).not.toHaveBeenCalled();
  });

  it('reads a native v2 transcript from Session Sync instead of the legacy object', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 2,
        cloudAgentSessionId: null,
        organizationId: fixture.organizationId,
      },
    ];

    const response = await readTranscript('user-data-export', fixture, nativeSessionSyncEnv());

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      info: unknown;
      sessionDiff: unknown;
      messages: unknown;
    };
    expect(body.info).toMatchObject({ id: fixture.sessionId });
    expect(body.sessionDiff).toEqual([]);
    expect(JSON.stringify(body.messages)).toContain('CANARY_TRANSCRIPT_PII');
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('reads a native CLI v2 transcript from Session Sync for an unrecorded version', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 0,
        cloudAgentSessionId: null,
        organizationId: fixture.organizationId,
      },
    ];

    const response = await readTranscript('user-data-export', fixture, nativeSessionSyncEnv());

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      info: unknown;
      sessionDiff: unknown;
      messages: unknown;
    };
    expect(body.info).toMatchObject({ id: fixture.sessionId });
    expect(body.sessionDiff).toEqual([]);
    expect(JSON.stringify(body.messages)).toContain('CANARY_TRANSCRIPT_PII');
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('falls back to legacy transcript when an unrecorded row is missing from sync', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 0,
        cloudAgentSessionId: null,
        organizationId: null,
      },
    ];

    const response = await readTranscript(
      'user-data-export',
      fixture,
      nativeSessionSyncEnv({ missing: true })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}');
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
  });

  it('falls back to the legacy transcript for a version 2 session missing from sync', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 2,
        cloudAgentSessionId: null,
        organizationId: null,
      },
    ];

    const response = await readTranscript(
      'user-data-export',
      fixture,
      nativeSessionSyncEnv({ missing: true })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}');
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
  });

  it('returns not found when a version 2 session is missing from sync and legacy', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 2,
        cloudAgentSessionId: null,
        organizationId: null,
      },
    ];
    activeStub = installDoStub({ stream: null });

    const response = await readTranscript(
      'user-data-export',
      fixture,
      nativeSessionSyncEnv({ missing: true })
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'session_transcript_not_found' });
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
  });

  it('fails the source when Session Sync omits an incomplete native message', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 2,
        cloudAgentSessionId: null,
        organizationId: null,
      },
    ];

    const response = await readTranscript(
      'user-data-export',
      fixture,
      nativeSessionSyncEnv({ incompleteMessage: true })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session_transcript_unavailable' });
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('fails a native v2 transcript read when Session Sync is unavailable', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 2,
        cloudAgentSessionId: null,
        organizationId: null,
      },
    ];

    const response = await readTranscript();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session_transcript_unavailable' });
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('fails a hosted transcript read rather than returning an empty legacy object', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 1,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        organizationId: null,
      },
    ];
    activeStub = installDoStub({ stream: null });

    const response = await readTranscript();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session_transcript_unavailable' });
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
  });

  it('fails a hosted transcript read when the legacy object is stored empty', async () => {
    dbRows = [
      {
        sessionId: fixture.sessionId,
        version: 1,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        organizationId: null,
      },
    ];
    activeStub = installDoStub({ empty: true });

    const response = await readTranscript();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session_transcript_unavailable' });
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
    expect(activeStub.getStoredExportStream).toHaveBeenCalledWith({ requireStoredItems: true });
    expect(activeStub.isDeleted).not.toHaveBeenCalled();
    expect(activeStub.isEmpty).not.toHaveBeenCalled();
  });

  it('does not pin organization_id for a personal export', async () => {
    const response = await readTranscript('user-data-export', {
      sessionId: fixture.sessionId,
      kiloUserId: fixture.kiloUserId,
    });

    expect(response.status).toBe(200);
    const query = dialect.sqlToQuery(dbCalls[0]!.where);
    expect(query.sql).not.toContain('organization_id');
    expect(query.params).toEqual([fixture.sessionId, fixture.kiloUserId]);
  });

  it('rejects other workloads without reading the transcript', async () => {
    const response = await readTranscript('web');

    expect(response.status).toBe(403);
    expect(dbCalls).toEqual([]);
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('answers not found when the session is not owned', async () => {
    dbRows = [];

    const response = await readTranscript();

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'session_transcript_not_found' });
    expect(mocks.readCommittedSessionRetirement).not.toHaveBeenCalled();
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('answers not found for a committed retirement without opening the DO', async () => {
    mocks.readCommittedSessionRetirement.mockResolvedValue(true);

    const response = await readTranscript();

    expect(response.status).toBe(404);
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('answers not found for a deleted DO without reading the transcript', async () => {
    activeStub = installDoStub({ deleted: true });

    const response = await readTranscript();

    expect(response.status).toBe(404);
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
    expect(activeStub.getStoredExportStream).toHaveBeenCalledWith({});
    expect(activeStub.isDeleted).not.toHaveBeenCalled();
    expect(activeStub.isEmpty).not.toHaveBeenCalled();
  });

  it('answers not found when the DO has no stored transcript', async () => {
    activeStub = installDoStub({ stream: null });

    const response = await readTranscript();

    expect(response.status).toBe(404);
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
  });

  it('rejects invalid requests without reading the transcript', async () => {
    const response = await readTranscript('user-data-export', {
      sessionId: fixture.sessionId,
      kiloUserId: '',
    });

    expect(response.status).toBe(400);
    expect(dbCalls).toEqual([]);
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('returns a fixed unavailable error and keeps canary values out of logs', async () => {
    const canary = 'CANARY_SESSION_TRANSCRIPT_PII';
    dbError = new Error(canary);

    const response = await readTranscript();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session_transcript_unavailable' });
    const logs = JSON.stringify((console.error as unknown as ReturnType<typeof vi.fn>).mock.calls);
    expect(logs).not.toContain(canary);
  });

  it('keeps DO read error messages out of logs', async () => {
    const canary = 'CANARY_DO_TRANSCRIPT_READ_PII';
    activeStub.getStoredExportStream.mockRejectedValue(new Error(canary));

    const response = await readTranscript();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'session_transcript_unavailable' });
    const logs = JSON.stringify((console.error as unknown as ReturnType<typeof vi.fn>).mock.calls);
    expect(logs).not.toContain(canary);
  });
});

describe('getSessionExportForDataExport', () => {
  const input = { sessionId: fixture.sessionId, kiloUserId: fixture.kiloUserId };
  const env = routeEnv as never;

  it('returns the stored transcript stream for the owner', async () => {
    const result = await getSessionExportForDataExport(env, input);

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected stream');
    expect(await new Response(result.stream).text()).toBe(
      '{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}'
    );
  });

  it('propagates database ownership lookup failures', async () => {
    const failure = new Error('CANARY_OWNERSHIP_READ_PII');
    dbError = failure;

    await expect(getSessionExportForDataExport(env, input)).rejects.toBe(failure);
    expect(mocks.getSessionIngestDO).not.toHaveBeenCalled();
  });

  it('propagates Durable Object transcript read failures', async () => {
    const failure = new Error('CANARY_DO_READ_PII');
    activeStub.getStoredExportStream.mockRejectedValue(failure);

    await expect(getSessionExportForDataExport(env, input)).rejects.toBe(failure);
  });

  it('refuses a deleted Durable Object', async () => {
    activeStub = installDoStub({ deleted: true });

    await expect(getSessionExportForDataExport(env, input)).resolves.toEqual({
      status: 'not_found',
    });
    expect(activeStub.getStoredExportStream).toHaveBeenCalledOnce();
    expect(activeStub.getStoredExportStream).toHaveBeenCalledWith({});
    expect(activeStub.isDeleted).not.toHaveBeenCalled();
    expect(activeStub.isEmpty).not.toHaveBeenCalled();
  });

  it('treats a Durable Object with no stored schema as not found', async () => {
    activeStub = installDoStub({ stream: null });

    await expect(getSessionExportForDataExport(env, input)).resolves.toEqual({
      status: 'not_found',
    });
  });
});

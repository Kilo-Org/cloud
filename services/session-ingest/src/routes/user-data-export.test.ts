import { STS_ISSUERS, STS_SESSION_INGEST_USER_DATA_EXPORT_READ } from '@kilocode/sts-contracts';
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
let dbRows: Array<{ sessionId: string }> = [];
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
  options: { deleted?: boolean; stream?: ReadableStream<Uint8Array> | null } = {}
) {
  const stub = {
    isDeleted: vi.fn(async () => options.deleted ?? false),
    getAllStream: vi.fn(async () =>
      options.stream === undefined
        ? new Blob(['{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}']).stream()
        : options.stream
    ),
  };
  mocks.getSessionIngestDO.mockReturnValue(stub);
  return stub;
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

async function readTranscript(workload = 'user-data-export', body: unknown = fixture) {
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
    routeEnv
  );
}

describe('user data export session transcript read', () => {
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
    expect(activeStub.isDeleted).toHaveBeenCalledOnce();
    expect(activeStub.getAllStream).toHaveBeenCalledOnce();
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
    expect(activeStub.getAllStream).not.toHaveBeenCalled();
  });

  it('answers not found when the DO has no stored transcript', async () => {
    activeStub = installDoStub({ stream: null });

    const response = await readTranscript();

    expect(response.status).toBe(404);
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
    activeStub.getAllStream.mockRejectedValue(new Error(canary));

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
    activeStub.getAllStream.mockRejectedValue(failure);

    await expect(getSessionExportForDataExport(env, input)).rejects.toBe(failure);
  });

  it('refuses a deleted Durable Object', async () => {
    activeStub = installDoStub({ deleted: true });

    await expect(getSessionExportForDataExport(env, input)).resolves.toEqual({
      status: 'not_found',
    });
    expect(activeStub.getAllStream).not.toHaveBeenCalled();
  });
});

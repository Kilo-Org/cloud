import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { SESSION_SYNC_LIMITS } from '@/lib/session-sync/client';
import { rootRouter } from './root-router';
import { sessionSyncRouter } from './session-sync-router';

// Do not import `jest` from '@jest/globals': the SWC transform hoists these
// `jest.mock` calls only with the global `jest`.
const mockSessionSyncWorkerUrl = { value: 'https://session-sync.example.test' };
const mockEnsureOrganizationAccess = jest.fn<Promise<unknown>, unknown[]>();
const mockCreateSessionSyncCaller = jest.fn<Promise<{ authorization: string }>, unknown[]>();
jest.mock('@/lib/web-config.server', () => ({
  get SESSION_SYNC_WORKER_URL() {
    return mockSessionSyncWorkerUrl.value;
  },
}));

jest.mock('@/lib/session-sync/caller', () => ({
  createSessionSyncCaller: (...args: unknown[]) => mockCreateSessionSyncCaller(...args),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
  };
});

const USER_ID = '00000000-0000-4000-8000-000000000101';
const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000202';
const TARGET_ORG_ID = '00000000-0000-4000-8000-000000000303';
const SESSION_ID = 'ses_test_1';
const SOURCE_ID = '00000000-0000-4000-8000-000000000404';
const BATCH_ID = '00000000-0000-4000-8000-000000000505';
const AUTHORIZATION = ['Bearer', 'caller-verified-uts-token'].join(' ');
const EXCHANGED_AUTHORIZATION = ['Bearer', 'exchanged-session-sync-grant'].join(' ');

const user = { id: USER_ID, is_admin: false } as User;

function liveState(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    sessionID: SESSION_ID,
    tenant: { type: 'user', id: USER_ID },
    deleted: false,
    creatorID: USER_ID,
    sourceID: null,
    position: 0,
    revision: 0,
    batches: 0,
    lastReceipt: null,
    usage: { entities: 0, inlineBytes: 0, blobBytes: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function receipt() {
  return {
    version: 1,
    sessionID: SESSION_ID,
    batchID: BATCH_ID,
    after: 0,
    through: 1,
    revision: 1,
    changes: 1,
    digest: 'a'.repeat(64),
    committedAt: 2,
  };
}

function page() {
  return {
    version: 1,
    sessionID: SESSION_ID,
    revision: 1,
    position: 1,
    entities: [],
    next: null,
  };
}

function createCaller(overrides: Partial<TRPCContext> = {}) {
  return sessionSyncRouter.createCaller({
    user,
    credential: 'human_bearer',
    authViaToken: true,
    headersList: new Headers({ authorization: AUTHORIZATION }),
    ...overrides,
  });
}

function fetchInit(fetchSpy: jest.SpiedFunction<typeof fetch>) {
  const init = fetchSpy.mock.calls[0]?.[1];
  if (!init) throw new Error('expected fetch init');
  return init;
}

describe('sessionSync router', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    mockEnsureOrganizationAccess.mockReset();
    mockCreateSessionSyncCaller.mockReset();
    mockCreateSessionSyncCaller.mockResolvedValue({ authorization: EXCHANGED_AUTHORIZATION });
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('mounts the six plain-JSON procedures on rootRouter', () => {
    for (const procedure of [
      'applyBatch',
      'delete',
      'getEntities',
      'getState',
      'register',
      'setStatus',
    ]) {
      expect(rootRouter._def.record).toHaveProperty(`sessionSync.${procedure}`);
    }
  });

  it('forwards getState to GET /v1/sessions/:id with the exchanged grant, not the caller header', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(liveState()), { status: 200 }));

    await expect(createCaller().getState({ sessionId: SESSION_ID })).resolves.toEqual(liveState());

    const url = fetchSpy.mock.calls[0]?.[0];
    expect(String(url)).toBe(`${mockSessionSyncWorkerUrl.value}/v1/sessions/${SESSION_ID}`);
    const init = fetchInit(fetchSpy);
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('authorization')).toBe(EXCHANGED_AUTHORIZATION);
    expect(new Headers(init.headers).get('authorization')).not.toBe(AUTHORIZATION);
    expect(init.redirect).toBe('error');
    expect(init.cache).toBe('no-store');
  });

  it('supports browser-session callers without an incoming Authorization header', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(liveState()), { status: 200 }));

    await expect(
      createCaller({ headersList: new Headers() }).getState({ sessionId: SESSION_ID })
    ).resolves.toEqual(liveState());
    expect(mockCreateSessionSyncCaller).toHaveBeenCalledWith(
      expect.objectContaining({ user, headersList: expect.any(Headers) }),
      undefined
    );
    expect(new Headers(fetchInit(fetchSpy).headers).get('authorization')).toBe(
      EXCHANGED_AUTHORIZATION
    );
  });

  it('rejects invalid session IDs before fetching', async () => {
    await expect(createCaller().getState({ sessionId: 'not-a-session' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('encodes the session ID into the upstream path', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(liveState()), { status: 200 }));
    const sessionId = 'ses_path?x=1/segment';
    await createCaller().getState({ sessionId });
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      `${mockSessionSyncWorkerUrl.value}/v1/sessions/${encodeURIComponent(sessionId)}`
    );
  });

  it('forwards register as PUT /v1/sessions/:id with the registration body', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(liveState({ sourceID: SOURCE_ID })), { status: 201 })
    );

    const result = await createCaller().register({
      sessionId: SESSION_ID,
      version: 1,
      sourceID: SOURCE_ID,
    });

    expect(result).toEqual(liveState({ sourceID: SOURCE_ID }));
    const init = fetchInit(fetchSpy);
    expect(init.method).toBe('PUT');
    expect(init.body).toBe(JSON.stringify({ version: 1, sourceID: SOURCE_ID }));
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
  });

  it('forwards delete as DELETE /v1/sessions/:id', async () => {
    const deleted = {
      version: 1,
      sessionID: SESSION_ID,
      tenant: { type: 'user', id: USER_ID },
      deleted: true,
      deletedAt: 3,
    };
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(deleted), { status: 200 }));

    await expect(createCaller().delete({ sessionId: SESSION_ID })).resolves.toMatchObject({
      deleted: true,
    });
    expect(fetchInit(fetchSpy).method).toBe('DELETE');
  });

  it('forwards applyBatch with the exact request body string without reserializing it', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(receipt()), { status: 200 }));
    const body = `${JSON.stringify(
      {
        version: 1,
        sourceID: SOURCE_ID,
        batchID: BATCH_ID,
        after: 0,
        through: 1,
        changes: [{ op: 'put', kind: 'message', id: 'message-1', value: { text: 'hi' } }],
      },
      null,
      2
    )}\n`;

    await expect(createCaller().applyBatch({ sessionId: SESSION_ID, body })).resolves.toEqual(
      receipt()
    );

    const init = fetchInit(fetchSpy);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(body);
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
  });

  it('rejects oversize batch strings, including multibyte bodies over the byte cap', async () => {
    const tooManyChars = 'x'.repeat(SESSION_SYNC_LIMITS.batchBytes + 1);
    await expect(
      createCaller().applyBatch({ sessionId: SESSION_ID, body: tooManyChars })
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });

    const multibyte = 'é'.repeat(SESSION_SYNC_LIMITS.batchBytes / 2 + 1);
    await expect(
      createCaller().applyBatch({ sessionId: SESSION_ID, body: multibyte })
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates the batch JSON envelope before calling the Worker', async () => {
    const invalid = JSON.stringify({
      version: 1,
      sourceID: SOURCE_ID,
      batchID: BATCH_ID,
      after: 2,
      through: 2,
      changes: [],
    });
    await expect(
      createCaller().applyBatch({ sessionId: SESSION_ID, body: invalid })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards setStatus as PUT /v1/sessions/:id/status', async () => {
    const status = { value: 'running', version: 1, updatedAt: 10 };
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(status), { status: 200 }));

    await expect(
      createCaller().setStatus({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        after: 0,
        status: 'running',
      })
    ).resolves.toEqual(status);

    const init = fetchInit(fetchSpy);
    expect(init.method).toBe('PUT');
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      `${mockSessionSyncWorkerUrl.value}/v1/sessions/${SESSION_ID}/status`
    );
    expect(JSON.parse(String(init.body))).toEqual({
      version: 1,
      sourceID: SOURCE_ID,
      after: 0,
      status: 'running',
    });
  });

  it('forwards getEntities with encoded query parameters', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(page()), { status: 200 }));

    await expect(
      createCaller().getEntities({
        sessionId: SESSION_ID,
        cursor: 'cursor-token',
        limit: 25,
        revision: 4,
      })
    ).resolves.toEqual(page());

    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      `${mockSessionSyncWorkerUrl.value}/v1/sessions/${SESSION_ID}/entities?cursor=cursor-token&limit=25&revision=4`
    );
  });

  it('checks organization membership and propagates the validated organization to the exchange', async () => {
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(liveState()), { status: 200 }));
    const caller = createCaller();

    await caller.getState({ sessionId: SESSION_ID, organizationId: TARGET_ORG_ID });

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      TARGET_ORG_ID
    );
    expect(mockCreateSessionSyncCaller).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      TARGET_ORG_ID
    );
  });

  it('does not exchange or fetch when organization membership is denied', async () => {
    mockEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization access denied' })
    );

    await expect(
      createCaller().getState({ sessionId: SESSION_ID, organizationId: TARGET_ORG_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockCreateSessionSyncCaller).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects an organization target that does not match the signed credential scope', async () => {
    const caller = createCaller({ signedOrganizationId: OTHER_ORG_ID });
    await expect(
      caller.getState({ sessionId: SESSION_ID, organizationId: TARGET_ORG_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockCreateSessionSyncCaller).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'invalid_request', 'BAD_REQUEST'],
    [401, 'invalid_grant', 'UNAUTHORIZED'],
    [403, 'creator_mismatch', 'FORBIDDEN'],
    [404, 'session_not_found', 'NOT_FOUND'],
    [409, 'position_conflict', 'CONFLICT'],
    [413, 'request_too_large', 'PAYLOAD_TOO_LARGE'],
    [429, 'rate_limited', 'TOO_MANY_REQUESTS'],
    [503, 'tenant_unavailable', 'SERVICE_UNAVAILABLE'],
    [500, 'internal_error', 'INTERNAL_SERVER_ERROR'],
  ] as const)('maps upstream HTTP %i / %s to %s', async (status, code, expectedCode) => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code, message: 'upstream refusal' } }), {
        status,
      })
    );
    await expect(createCaller().getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: expectedCode,
      message: 'upstream refusal',
    });
  });

  it('maps malformed upstream success bodies to an internal error', async () => {
    fetchSpy.mockResolvedValue(new Response('{"unexpected":true}', { status: 200 }));
    await expect(createCaller().getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('maps transport failures to SERVICE_UNAVAILABLE', async () => {
    fetchSpy.mockRejectedValue(new TypeError('network down'));
    await expect(createCaller().getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});

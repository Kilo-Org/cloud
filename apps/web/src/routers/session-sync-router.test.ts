import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import type { User } from '@kilocode/db/schema';

let mockSessionSyncWorkerUrl = 'https://sync.test';
const mockEnsureOrganizationAccess =
  jest.fn<(ctx: unknown, organizationId: string, roles?: readonly string[]) => Promise<string>>();

jest.mock('@/lib/web-config.server', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/web-config.server');
  return {
    ...actual,
    get SESSION_SYNC_WORKER_URL() {
      return mockSessionSyncWorkerUrl;
    },
  };
});

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: (ctx: unknown, organizationId: string, roles?: readonly string[]) =>
      mockEnsureOrganizationAccess(ctx, organizationId, roles),
  };
});

import type * as SessionSyncRouterModule from './session-sync-router';

let sessionSyncRouter: typeof SessionSyncRouterModule.sessionSyncRouter;

const USER = { id: 'user-1', api_token_pepper: 'pepper-1' } as User;
const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const SESSION_ID = 'ses_synthetic';
const SOURCE_ID = '00000000-0000-4000-8000-000000000011';
const BATCH_ID = '00000000-0000-4000-8000-000000000012';

const liveState = {
  version: 1 as const,
  sessionID: SESSION_ID,
  tenant: { type: 'user' as const, id: USER.id },
  deleted: false as const,
  creatorID: USER.id,
  sourceID: SOURCE_ID,
  position: 0,
  revision: 0,
  batches: 0,
  lastReceipt: null,
  usage: { entities: 0, inlineBytes: 0, blobBytes: 0 },
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const receipt = {
  version: 1 as const,
  sessionID: SESSION_ID,
  batchID: BATCH_ID,
  after: 0,
  through: 1,
  revision: 1,
  changes: 1,
  digest: 'a'.repeat(64),
  committedAt: 1_700_000_001_000,
};

const fetchMock = jest.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function exchangeBody(organizationId?: string) {
  return {
    version: 1,
    token: 'grant-token-1',
    expiresAt: '2026-01-01T00:01:00.000Z',
    tenant: organizationId
      ? { type: 'organization', id: organizationId }
      : { type: 'user', id: USER.id },
    userID: USER.id,
  };
}

beforeAll(async () => {
  ({ sessionSyncRouter } = await import('./session-sync-router'));
});

beforeEach(() => {
  mockSessionSyncWorkerUrl = 'https://sync.test';
  mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
  jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
});

afterEach(() => {
  jest.restoreAllMocks();
  fetchMock.mockReset();
});

describe('sessionSyncRouter', () => {
  test('reads state with a server-signed transcript credential', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(liveState));
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(caller.getState({ sessionId: SESSION_ID })).resolves.toEqual(liveState);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`https://sync.test/v1/sessions/${SESSION_ID}`);
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    const authorization = new Headers(init?.headers).get('authorization');
    expect(authorization).toMatch(/^SessionTranscript /);
    expect(decodeJwt(authorization!.slice('SessionTranscript '.length))).toMatchObject({
      sub: USER.id,
      aud: 'session-sync:transcript',
      sessionID: SESSION_ID,
    });
  });

  test('reads an entity page with cursor, limit, revision, and organization scope', async () => {
    const page = {
      version: 1 as const,
      sessionID: SESSION_ID,
      revision: 2,
      position: 3,
      entities: [
        {
          kind: 'message' as const,
          id: 'msg_1',
          revision: 2,
          value: { text: 'hello' },
        },
      ],
      next: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(page));
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.getEntities({
        sessionId: SESSION_ID,
        organizationId: ORG_A,
        cursor: 'cursor-1',
        limit: 10,
        revision: 2,
      })
    ).resolves.toEqual(page);

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: USER }),
      ORG_A,
      undefined
    );
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      `https://sync.test/v1/sessions/${SESSION_ID}/entities?cursor=cursor-1&limit=10&revision=2`
    );
    const authorization = new Headers(init?.headers).get('authorization');
    expect(decodeJwt(authorization!.slice('SessionTranscript '.length))).toMatchObject({
      sub: USER.id,
      sessionID: SESSION_ID,
      organizationID: ORG_A,
    });
  });

  test('registers a session through an exchanged sync grant without returning the grant', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeBody(ORG_A)))
      .mockResolvedValueOnce(jsonResponse(liveState, 201));
    const caller = sessionSyncRouter.createCaller({ user: USER });

    const result = await caller.register({
      sessionId: SESSION_ID,
      organizationId: ORG_A,
      version: 1,
      sourceID: SOURCE_ID,
    });

    expect(result).toEqual(liveState);
    expect(JSON.stringify(result)).not.toContain('grant-token-1');
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: USER }),
      ORG_A,
      undefined
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [exchangeUrl, exchangeInit] = fetchMock.mock.calls[0]!;
    expect(String(exchangeUrl)).toBe('https://sync.test/v1/auth/exchange');
    expect(exchangeInit).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
    });
    expect(JSON.parse(String(exchangeInit?.body))).toEqual({
      version: 1,
      organizationID: ORG_A,
    });
    const exchangeAuthorization = new Headers(exchangeInit?.headers).get('authorization');
    expect(exchangeAuthorization).toMatch(/^Bearer /);
    expect(decodeJwt(exchangeAuthorization!.slice('Bearer '.length))).toMatchObject({
      kiloUserId: USER.id,
      apiTokenPepper: USER.api_token_pepper,
      aud: 'kilo-api',
      tokenPurpose: 'human-api',
      credentialExchange: true,
    });

    const [registerUrl, registerInit] = fetchMock.mock.calls[1]!;
    expect(String(registerUrl)).toBe(`https://sync.test/v1/sessions/${SESSION_ID}`);
    expect(registerInit?.method).toBe('PUT');
    expect(new Headers(registerInit?.headers).get('authorization')).toBe('Bearer grant-token-1');
    expect(JSON.parse(String(registerInit?.body))).toEqual({ version: 1, sourceID: SOURCE_ID });
  });

  test('applies a batch as the exact serialized batch body', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeBody()))
      .mockResolvedValueOnce(jsonResponse(receipt));
    const caller = sessionSyncRouter.createCaller({ user: USER });
    const changes = [
      {
        op: 'put' as const,
        kind: 'message' as const,
        id: 'msg_1',
        value: { text: 'hello' },
      },
    ];

    await expect(
      caller.applyBatch({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        batchID: BATCH_ID,
        after: 0,
        through: 1,
        changes,
      })
    ).resolves.toEqual(receipt);

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ version: 1 });
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(String(url)).toBe(`https://sync.test/v1/sessions/${SESSION_ID}/batches`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      version: 1,
      sourceID: SOURCE_ID,
      batchID: BATCH_ID,
      after: 0,
      through: 1,
      changes,
    });
  });

  test('rejects a batch whose through is not greater than after before fetching', async () => {
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.applyBatch({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        batchID: BATCH_ID,
        after: 2,
        through: 1,
        changes: [],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('updates status and deletes through exchanged grants', async () => {
    const status = {
      value: 'busy',
      version: 4,
      updatedAt: 1_700_000_002_000,
    };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeBody()))
      .mockResolvedValueOnce(jsonResponse(status))
      .mockResolvedValueOnce(jsonResponse(exchangeBody()))
      .mockResolvedValueOnce(
        jsonResponse({
          version: 1,
          sessionID: SESSION_ID,
          tenant: { type: 'user', id: USER.id },
          deleted: true,
          deletedAt: 1_700_000_003_000,
        })
      );
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.setStatus({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        after: 3,
        status: 'busy',
      })
    ).resolves.toEqual(status);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      `https://sync.test/v1/sessions/${SESSION_ID}/status`
    );
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('PUT');
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      version: 1,
      sourceID: SOURCE_ID,
      after: 3,
      status: 'busy',
    });

    await expect(caller.delete({ sessionId: SESSION_ID })).resolves.toMatchObject({
      deleted: true,
    });
    expect(String(fetchMock.mock.calls[3]![0])).toBe(`https://sync.test/v1/sessions/${SESSION_ID}`);
    expect(fetchMock.mock.calls[3]![1]?.method).toBe('DELETE');
    expect(new Headers(fetchMock.mock.calls[3]![1]?.headers).get('authorization')).toBe(
      'Bearer grant-token-1'
    );
  });

  test('refuses a signed organization mismatch without calling the worker', async () => {
    const caller = sessionSyncRouter.createCaller({
      user: USER,
      signedOrganizationId: ORG_A,
    });

    await expect(
      caller.getState({ sessionId: SESSION_ID, organizationId: ORG_B })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses a cross-organization caller rejected by membership access', async () => {
    mockEnsureOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization access denied' })
    );
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.delete({ sessionId: SESSION_ID, organizationId: ORG_B })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: USER }),
      ORG_B,
      undefined
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses a signed-in personal caller naming an organization', async () => {
    const caller = sessionSyncRouter.createCaller({
      user: USER,
      utsPersonalScopeOnly: true,
    });

    await expect(
      caller.getState({ sessionId: SESSION_ID, organizationId: ORG_A })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('throws PRECONDITION_FAILED when the Session Sync Worker URL is unconfigured', async () => {
    mockSessionSyncWorkerUrl = '';
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(caller.getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Session sync is not configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    [403, { error: { code: 'organization_access_denied', message: 'denied' } }, 'FORBIDDEN'],
    [404, { error: { code: 'session_not_found', message: 'missing' } }, 'NOT_FOUND'],
    [409, { error: { code: 'revision_changed', message: 'changed' } }, 'CONFLICT'],
    [429, { error: { code: 'rate_limited', message: 'slow down' } }, 'TOO_MANY_REQUESTS'],
    [503, { error: { code: 'service_overloaded', message: 'busy' } }, 'SERVICE_UNAVAILABLE'],
  ] as const)('maps upstream status %i to %s', async (status, body, expectedCode) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(body, status));
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(caller.getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: expectedCode,
      message: body.error.message,
    });
  });

  test('rejects a malformed upstream response as BAD_GATEWAY', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ unexpected: true }));
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(caller.getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Invalid response from session sync',
    });
  });

  test('rejects unknown credential fields instead of accepting raw tokens', async () => {
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.register({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        token: 'raw-token',
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses an omitted organization scope when the credential is bound to an organization', async () => {
    const caller = sessionSyncRouter.createCaller({
      user: USER,
      signedOrganizationId: ORG_A,
    });

    await expect(caller.getState({ sessionId: SESSION_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    ['a mismatched user', { ...exchangeBody(ORG_A), userID: 'user-2' }],
    [
      'a mismatched tenant',
      { ...exchangeBody(ORG_A), tenant: { type: 'organization', id: ORG_B } },
    ],
  ] as const)('rejects an exchange response for %s as BAD_GATEWAY', async (_label, response) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(response));
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.register({
        sessionId: SESSION_ID,
        organizationId: ORG_A,
        version: 1,
        sourceID: SOURCE_ID,
      })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Invalid response from session sync',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('maps an upstream exchange failure before mutating the session', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'account_blocked', message: 'blocked' } }, 403)
    );
    const caller = sessionSyncRouter.createCaller({ user: USER });

    await expect(
      caller.register({
        sessionId: SESSION_ID,
        organizationId: ORG_A,
        version: 1,
        sourceID: SOURCE_ID,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'blocked' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://sync.test/v1/auth/exchange');
  });

  test.each([
    ['a missing session prefix', { sessionId: 'abc' }],
    ['a session ID with a control character', { sessionId: 'ses_bad\nid' }],
    ['a session ID with an unpaired surrogate', { sessionId: 'ses_bad\uD800id' }],
  ] as const)('rejects %s with a descriptive BAD_REQUEST', async (_label, input) => {
    const caller = sessionSyncRouter.createCaller({ user: USER });

    const rejection = await caller.getState(input).catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: 'BAD_REQUEST' });
    expect(rejection instanceof TRPCError ? rejection.message : '').toMatch(/sessionId/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('rejects an invalid status value with the schema constraint in the error', async () => {
    const caller = sessionSyncRouter.createCaller({ user: USER });

    const rejection = await caller
      .setStatus({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        after: 0,
        status: 'Not A Status',
      })
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: 'BAD_REQUEST' });
    expect(rejection instanceof TRPCError ? rejection.message : '').toMatch(
      /status|pattern|lowercase/i
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('rejects an invalid part-removed target before fetching', async () => {
    const caller = sessionSyncRouter.createCaller({ user: USER });

    const rejection = await caller
      .applyBatch({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        batchID: BATCH_ID,
        after: 0,
        through: 1,
        changes: [
          {
            op: 'remove',
            kind: 'message',
            id: 'msg_1',
            cause: 'part-removed',
          },
        ],
      })
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: 'BAD_REQUEST' });
    expect(rejection instanceof TRPCError ? rejection.message : '').toContain(
      '`part-removed` only removes message-part or asset entities'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('rejects an oversized inline batch value before fetching', async () => {
    const caller = sessionSyncRouter.createCaller({ user: USER });

    const rejection = await caller
      .applyBatch({
        sessionId: SESSION_ID,
        version: 1,
        sourceID: SOURCE_ID,
        batchID: BATCH_ID,
        after: 0,
        through: 1,
        changes: [
          {
            op: 'put',
            kind: 'message',
            id: 'msg_1',
            value: { text: 'a'.repeat(64 * 1024) },
          },
        ],
      })
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: 'BAD_REQUEST' });
    expect(rejection instanceof TRPCError ? rejection.message : '').toContain(
      'Inline value exceeds'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

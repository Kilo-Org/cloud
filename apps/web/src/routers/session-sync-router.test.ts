/* eslint-disable import/first -- the fakes must be installed before the router modules load */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

let mockSessionSyncWorkerUrl = 'https://sync.test';
const mockEnsureOrganizationAccess = jest.fn<
  Promise<string>,
  [ctx: unknown, organizationId: string]
>();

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
    ensureOrganizationAccess: (ctx: unknown, organizationId: string) =>
      mockEnsureOrganizationAccess(ctx, organizationId),
  };
});

import { decodeJwt } from 'jose';
import { TRPCError } from '@trpc/server';
import { normalizeSessionTranscriptEnvironment } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  classifyKiloDelegationCredential,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';
import { rootRouter } from '@/routers/root-router';
import { encodeCursor } from '@/lib/session-sync/session-sync-client';

const SESSION_ID = 'ses_session_sync_router';
const SOURCE_ID = '00000000-0000-4000-8000-000000000001';
const BATCH_ID = '00000000-0000-4000-8000-000000000002';
const ORG_A = '00000000-0000-4000-8000-000000000003';
const ORG_B = '00000000-0000-4000-8000-000000000004';
const FOREIGN_ORG = '00000000-0000-4000-8000-000000000005';
const DIGEST = 'a'.repeat(64);
const BASE_URL = 'https://sync.test';

type FetchMock = jest.Mock<ReturnType<typeof fetch>, Parameters<typeof fetch>>;

const createRootCaller = createCallerFactory(rootRouter);
type Caller = ReturnType<typeof createRootCaller>;

const member: User = defineTestUser({
  api_token_pepper: 'session-sync-router-member-pepper',
});

beforeEach(() => {
  mockEnsureOrganizationAccess.mockReset();
  mockEnsureOrganizationAccess.mockImplementation(async (_ctx, organizationId) => {
    if (organizationId === FOREIGN_ORG) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization access denied' });
    }
    return 'member';
  });
});

afterEach(() => {
  mockSessionSyncWorkerUrl = BASE_URL;
  jest.restoreAllMocks();
});

function callerFor(user: User, extra: Record<string, unknown> = {}): Caller {
  return createRootCaller({ user, ...extra } as never);
}

function installFetch(): FetchMock {
  const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
  return fetchMock;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function liveState(userID = member.id, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    sessionID: SESSION_ID,
    tenant: { type: 'user', id: userID },
    deleted: false,
    creatorID: userID,
    sourceID: null,
    position: 0,
    revision: 0,
    batches: 0,
    lastReceipt: null,
    usage: { entities: 0, inlineBytes: 0, blobBytes: 0 },
    createdAt: 1,
    updatedAt: 1,
    status: null,
    ...overrides,
  };
}

function deletedState(tenant: { type: 'user' | 'organization'; id: string }) {
  return {
    version: 1,
    sessionID: SESSION_ID,
    tenant,
    deleted: true,
    deletedAt: 2,
  };
}

function exchangeResponse(
  tenant: { type: 'user' | 'organization'; id: string },
  token = 'sync-grant-token'
) {
  return {
    version: 1,
    token,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    tenant,
    userID: member.id,
  };
}

function authorizationOf(init: RequestInit | undefined): string | null {
  return new Headers(init?.headers).get('authorization');
}

function expectNoFetch(fetchMock: FetchMock): void {
  expect(fetchMock).not.toHaveBeenCalled();
}

describe('sessionSync router', () => {
  test('getState reads with a SessionTranscript credential scoped to the session', async () => {
    const fetchMock = installFetch();
    const expected = liveState();
    fetchMock.mockResolvedValueOnce(jsonResponse(expected));

    const result = await callerFor(member).sessionSync.getState({ sessionID: SESSION_ID });

    expect(result).toEqual(expected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${BASE_URL}/v1/sessions/${SESSION_ID}`);
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error');
    expect(init?.cache).toBe('no-store');
    const authorization = authorizationOf(init);
    expect(authorization).toMatch(/^SessionTranscript /);
    const claims = decodeJwt(authorization?.split(' ')[1] ?? '');
    expect(claims).toMatchObject({
      sub: member.id,
      sessionID: SESSION_ID,
      aud: 'session-sync:transcript',
      iss: 'kilo-web',
      env: normalizeSessionTranscriptEnvironment(
        process.env.VERCEL_TARGET_ENV ?? process.env.NODE_ENV
      ),
    });
    expect(claims).not.toHaveProperty('organizationID');
  });

  test('getState forwards an organization-scoped transcript claim after checking membership', async () => {
    const fetchMock = installFetch();
    const expected = liveState(member.id, {
      tenant: { type: 'organization', id: ORG_A },
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(expected));

    const result = await callerFor(member).sessionSync.getState({
      sessionID: SESSION_ID,
      organizationId: ORG_A,
    });

    expect(result).toEqual(expected);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORG_A);
    const authorization = authorizationOf(fetchMock.mock.calls[0]?.[1]);
    const claims = decodeJwt(authorization?.split(' ')[1] ?? '');
    expect(claims).toMatchObject({
      sub: member.id,
      sessionID: SESSION_ID,
      organizationID: ORG_A,
      aud: 'session-sync:transcript',
    });
  });

  test('register exchanges a short-lived server credential for a sync grant and never forwards raw Kilo credentials', async () => {
    const fetchMock = installFetch();
    const request = { version: 1 as const, sourceID: SOURCE_ID };
    const expected = liveState(member.id, { sourceID: SOURCE_ID });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeResponse({ type: 'user', id: member.id })))
      .mockResolvedValueOnce(jsonResponse(expected, 201));

    const result = await callerFor(member).sessionSync.register({
      sessionID: SESSION_ID,
      request,
    });

    expect(result).toEqual(expected);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [exchangeUrl, exchangeInit] = fetchMock.mock.calls[0] ?? [];
    expect(String(exchangeUrl)).toBe(`${BASE_URL}/v1/auth/exchange`);
    expect(exchangeInit?.method).toBe('POST');
    expect(exchangeInit?.redirect).toBe('error');
    expect(exchangeInit?.cache).toBe('no-store');
    expect(exchangeInit?.body).toBe(JSON.stringify({ version: 1 }));
    const exchangeAuthorization = authorizationOf(exchangeInit);
    expect(exchangeAuthorization).toMatch(/^Bearer /);
    const kiloToken = exchangeAuthorization?.split(' ')[1] ?? '';
    const verified = await verifyKiloTokenForPolicy(kiloToken, getEnvVariable('NEXTAUTH_SECRET'), {
      audience: KILO_API_AUDIENCE,
      mode: 'allow-legacy',
    });
    expect(verified.userId).toBe(member.id);
    expect(classifyKiloDelegationCredential(verified)).toMatchObject({
      eligible: true,
      credentialKind: 'human-api',
    });

    const [writeUrl, writeInit] = fetchMock.mock.calls[1] ?? [];
    expect(String(writeUrl)).toBe(`${BASE_URL}/v1/sessions/${SESSION_ID}`);
    expect(writeInit?.method).toBe('PUT');
    expect(writeInit?.redirect).toBe('error');
    expect(writeInit?.cache).toBe('no-store');
    expect(writeInit?.body).toBe(JSON.stringify(request));
    expect(authorizationOf(writeInit)).toBe('Bearer sync-grant-token');
    expect(authorizationOf(writeInit)).not.toBe(`Bearer ${kiloToken}`);
  });

  test('delete exchanges an organization grant and validates the returned tenant', async () => {
    const fetchMock = installFetch();
    const tenant = { type: 'organization' as const, id: ORG_A };
    const expected = deletedState(tenant);
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeResponse(tenant)))
      .mockResolvedValueOnce(jsonResponse(expected));

    const result = await callerFor(member).sessionSync.delete({
      sessionID: SESSION_ID,
      organizationId: ORG_A,
    });

    expect(result).toEqual(expected);
    const [exchangeUrl, exchangeInit] = fetchMock.mock.calls[0] ?? [];
    expect(String(exchangeUrl)).toBe(`${BASE_URL}/v1/auth/exchange`);
    expect(exchangeInit?.body).toBe(JSON.stringify({ version: 1, organizationID: ORG_A }));
    const [writeUrl, writeInit] = fetchMock.mock.calls[1] ?? [];
    expect(String(writeUrl)).toBe(`${BASE_URL}/v1/sessions/${SESSION_ID}`);
    expect(writeInit?.method).toBe('DELETE');
    expect(authorizationOf(writeInit)).toBe('Bearer sync-grant-token');
  });

  test('applyBatch sends the serialized batch body once and returns the receipt', async () => {
    const fetchMock = installFetch();
    const batch = {
      version: 1 as const,
      sourceID: SOURCE_ID,
      batchID: BATCH_ID,
      after: 0,
      through: 1,
      changes: [
        {
          op: 'put' as const,
          kind: 'message' as const,
          id: 'message-1',
          value: { text: 'hello' },
        },
      ],
    };
    const receipt = {
      version: 1 as const,
      sessionID: SESSION_ID,
      batchID: BATCH_ID,
      after: 0,
      through: 1,
      revision: 1,
      changes: 1,
      digest: DIGEST,
      committedAt: 10,
    };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeResponse({ type: 'user', id: member.id })))
      .mockResolvedValueOnce(jsonResponse(receipt));

    const result = await callerFor(member).sessionSync.applyBatch({
      sessionID: SESSION_ID,
      batch,
    });

    expect(result).toEqual(receipt);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(String(url)).toBe(`${BASE_URL}/v1/sessions/${SESSION_ID}/batches`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify(batch));
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  });

  test('setStatus sends the exact status request and returns the stored status', async () => {
    const fetchMock = installFetch();
    const request = {
      version: 1 as const,
      sourceID: SOURCE_ID,
      after: 0,
      status: 'busy',
    };
    const status = { value: 'busy', version: 1, updatedAt: 10 };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(exchangeResponse({ type: 'user', id: member.id })))
      .mockResolvedValueOnce(jsonResponse(status));

    const result = await callerFor(member).sessionSync.setStatus({
      sessionID: SESSION_ID,
      request,
    });

    expect(result).toEqual(status);
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(String(url)).toBe(`${BASE_URL}/v1/sessions/${SESSION_ID}/status`);
    expect(init?.method).toBe('PUT');
    expect(init?.body).toBe(JSON.stringify(request));
  });

  test('getEntities reads with a transcript credential and forwards page query fields', async () => {
    const fetchMock = installFetch();
    const cursor = encodeCursor({ kind: 'message', id: 'message-1' });
    const page = {
      version: 1,
      sessionID: SESSION_ID,
      revision: 3,
      position: 5,
      entities: [],
      next: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(page));

    const result = await callerFor(member).sessionSync.getEntities({
      sessionID: SESSION_ID,
      cursor,
      limit: 10,
      revision: 3,
    });

    expect(result).toEqual(page);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    const parsedUrl = new URL(String(url));
    expect(parsedUrl.origin).toBe(BASE_URL);
    expect(parsedUrl.pathname).toBe(`/v1/sessions/${SESSION_ID}/entities`);
    expect(parsedUrl.searchParams.get('cursor')).toBe(cursor);
    expect(parsedUrl.searchParams.get('limit')).toBe('10');
    expect(parsedUrl.searchParams.get('revision')).toBe('3');
    expect(authorizationOf(init)).toMatch(/^SessionTranscript /);
  });

  test('forwards an already admitted session-sync UTS bearer without exchanging', async () => {
    const fetchMock = installFetch();
    const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString(
      'base64url'
    );
    const payload = Buffer.from(JSON.stringify({ scope: 'session-sync:grants.exchange' })).toString(
      'base64url'
    );
    const utsToken = `${header}.${payload}.signature`;
    const request = { version: 1 as const, sourceID: SOURCE_ID };
    fetchMock.mockResolvedValueOnce(jsonResponse(liveState(member.id, { sourceID: SOURCE_ID })));

    const caller = callerFor(member, {
      userBearerFamily: 'uts',
      headersList: new Headers({ authorization: `Bearer ${utsToken}` }),
    });
    const result = await caller.sessionSync.register({
      sessionID: SESSION_ID,
      request,
    });

    expect(result).toMatchObject({ sourceID: SOURCE_ID });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${BASE_URL}/v1/sessions/${SESSION_ID}`);
    expect(authorizationOf(init)).toBe(`Bearer ${utsToken}`);
  });

  test('rejects a personal target from an organization-bound credential', async () => {
    const fetchMock = installFetch();
    const caller = callerFor(member, { signedOrganizationId: ORG_A });

    await expect(caller.sessionSync.getState({ sessionID: SESSION_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expectNoFetch(fetchMock);
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
  });

  test('rejects an organization target outside the signed organization scope', async () => {
    const fetchMock = installFetch();
    const caller = callerFor(member, { signedOrganizationId: ORG_A });

    await expect(
      caller.sessionSync.getState({ sessionID: SESSION_ID, organizationId: ORG_B })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expectNoFetch(fetchMock);
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
  });

  test('rejects an organization the caller is not a member of before calling the worker', async () => {
    const fetchMock = installFetch();
    const caller = callerFor(member);

    await expect(
      caller.sessionSync.getState({ sessionID: SESSION_ID, organizationId: FOREIGN_ORG })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expectNoFetch(fetchMock);
  });

  test('maps an upstream 403 refusal to TRPCError FORBIDDEN', async () => {
    const fetchMock = installFetch();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 'creator_mismatch',
            message: 'Only the session creator can access this session',
          },
        },
        403
      )
    );

    const error = await callerFor(member)
      .sessionSync.getState({ sessionID: SESSION_ID })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the session creator can access this session',
    });
  });

  test('maps an upstream 404 refusal to TRPCError NOT_FOUND', async () => {
    const fetchMock = installFetch();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { code: 'session_not_found', message: 'The session is not registered' } },
        404
      )
    );

    const error = await callerFor(member)
      .sessionSync.getState({ sessionID: SESSION_ID })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({
      code: 'NOT_FOUND',
      message: 'The session is not registered',
    });
  });

  test('fails closed when SESSION_SYNC_WORKER_URL is unconfigured', async () => {
    mockSessionSyncWorkerUrl = '';
    const fetchMock = installFetch();

    await expect(
      callerFor(member).sessionSync.getState({ sessionID: SESSION_ID })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expectNoFetch(fetchMock);
  });

  test('validates session IDs, page cursors, and batch windows before calling the worker', async () => {
    const fetchMock = installFetch();
    const caller = callerFor(member);

    await expect(caller.sessionSync.getState({ sessionID: 'bad' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller.sessionSync.getState({ sessionID: `ses_${String.fromCharCode(1)}` })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.sessionSync.getEntities({ sessionID: SESSION_ID, cursor: 'not-a-cursor' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.sessionSync.applyBatch({
        sessionID: SESSION_ID,
        batch: {
          version: 1,
          sourceID: SOURCE_ID,
          batchID: BATCH_ID,
          after: 2,
          through: 2,
          changes: [],
        },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNoFetch(fetchMock);
  });
});

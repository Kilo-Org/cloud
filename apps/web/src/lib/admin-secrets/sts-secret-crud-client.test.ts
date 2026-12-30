import { setImmediate } from 'node:timers/promises';
import {
  SECRET_CRUD_ROUTE_TIMEOUT_MS,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
} from '@kilocode/sts-contracts';

const mockMintAccountToken = jest.fn();
const mockWorkloadToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: () => ({ environment: 'development' }),
  mintFromRequestSession: (...args: unknown[]) => mockMintAccountToken(...args),
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  localStsIssuer: () => 'http://localhost:8830',
  stsServiceToken: (...args: unknown[]) => mockWorkloadToken(...args),
  stsServiceTokenFrom: (...args: unknown[]) => mockWorkloadToken(...args),
}));

import {
  StsConfirmationExpiredError,
  StsStaffStepUpRequiredError,
  callStsSecretCrud,
  resolveSecretCrudCredentials,
} from './sts-secret-crud-client';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const session = {
  handle: 'handle-1',
  expiresAt: 2_000_000_000,
  generation: 'generation-1',
  reservationLive: false,
  sso: null,
};

const operator = { user: { id: 'staff-1' }, webSessionId: 'session-1', utsBrowserSession: session };

const approve = (approval: boolean, mintSession: RequestSessionMintSession | undefined) =>
  callStsSecretCrud(
    STS_SECRET_CRUD_APPROVE_PATH,
    { requestId: 'request-1', approvalNonce: 'nonce-1' },
    {
      ctx: { ...operator, utsBrowserSession: mintSession },
      approval,
      confirmationCode: approval ? 'code-1' : undefined,
    }
  );

describe('callStsSecretCrud staff token mint failures', () => {
  beforeEach(() => {
    mockMintAccountToken.mockReset();
    mockWorkloadToken.mockReset().mockResolvedValue('workload-token');
  });

  test('an approval mint refused on a live session means the confirmation expired', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'refused',
      reason: 'denied',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(true, session)).rejects.toBeInstanceOf(StsConfirmationExpiredError);
  });

  test('a base-scope mint refused on a live session still asks for re-authentication', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'refused',
      reason: 'denied',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(false, session)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
  });

  test('an ended session asks for re-authentication, even on an approval', async () => {
    mockMintAccountToken.mockResolvedValue({ kind: 'invalid_session' });
    await expect(approve(true, session)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
  });

  test.each([
    ['no session', undefined],
    ['an unscoped session', { ...session, generation: null }],
    ['a session holding a live reservation', { ...session, reservationLive: true }],
    ['an expired session', { ...session, expiresAt: Math.floor(Date.now() / 1000) - 1 }],
  ])('refuses %s before calling UTS', async (_label, mintSession) => {
    await expect(approve(true, mintSession)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(mockWorkloadToken).not.toHaveBeenCalled();
  });

  test('uses the confirmed staff credential and refuses a redirect without following it', async () => {
    mockMintAccountToken.mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json(
          { status: 'ok' },
          { status: 307, headers: { location: 'https://other.invalid' } }
        )
      );
    try {
      await expect(approve(true, session)).rejects.toMatchObject({
        result: { status: 'unavailable' },
      });
      expect(mockMintAccountToken).toHaveBeenCalledWith(
        expect.objectContaining({
          session,
          userId: operator.user.id,
          webSessionId: operator.webSessionId,
          target: { scope: 'sts:secret-crud.approve', confirmationCode: 'code-1' },
          requireSessionDeadline: true,
        })
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ redirect: 'manual' })
      );
    } finally {
      fetch.mockRestore();
    }
  });

  test('refuses a redirect without waiting for its body cancellation', async () => {
    mockMintAccountToken.mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    const cancellation = Promise.withResolvers<void>();
    const cancel = jest.fn(() => cancellation.promise);
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 307 }));
    try {
      const result = approve(true, session).catch((error: unknown) => error);
      await expect(Promise.race([result, setImmediate()])).resolves.toMatchObject({
        result: { status: 'unavailable' },
      });
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      cancellation.resolve();
      fetch.mockRestore();
    }
  });

  test('does not redeem a confirmation code when the STS workload mint fails', async () => {
    mockWorkloadToken.mockRejectedValueOnce(new Error('sts unavailable'));
    await expect(approve(true, session)).rejects.toMatchObject({
      result: { status: 'unavailable', retryAfterSeconds: 30 },
    });
    expect(mockMintAccountToken).not.toHaveBeenCalled();
  });
});

describe('callStsSecretCrud blind-write binding', () => {
  beforeEach(() => {
    mockMintAccountToken.mockReset().mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    mockWorkloadToken.mockReset().mockResolvedValue('workload-token');
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ status: 'ok' }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('mints the staff token for the exact write target, and omits it when not provided', async () => {
    const requestId = '11111111-1111-4111-8111-111111111111';
    const secretCrudWrite = { request_id: requestId, value_sha256: 'a'.repeat(64) };

    await callStsSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      { requestId, value: 'blind-value' },
      { ctx: operator, secretCrudWrite }
    );
    await callStsSecretCrud(STS_SECRET_CRUD_EXECUTE_DELETE_PATH, { requestId }, { ctx: operator });

    expect(mockMintAccountToken).toHaveBeenCalledTimes(2);
    expect(mockMintAccountToken.mock.calls[0]?.[0].target).toEqual({
      scope: 'sts:secret-crud',
      secretCrudWrite,
    });
    expect(mockMintAccountToken.mock.calls[1]?.[0].target).not.toHaveProperty('secretCrudWrite');
  });
});

describe('callStsSecretCrud timeouts', () => {
  beforeEach(() => {
    mockMintAccountToken.mockReset().mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    mockWorkloadToken.mockReset().mockResolvedValue('workload-token');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockFetchAndTimeout() {
    const controller = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    let capturedInit: RequestInit | undefined;
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedInit = init;
      return Response.json({ status: 'ok' });
    });
    return { controller, timeout, fetch, init: () => capturedInit };
  }

  test('uses the default contract timeout and forwards its signal to fetch', async () => {
    const { controller, timeout, init } = mockFetchAndTimeout();

    await callStsSecretCrud(STS_SECRET_CRUD_APPROVE_PATH, {}, { ctx: operator });

    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(SECRET_CRUD_ROUTE_TIMEOUT_MS.default);
    expect(init()).toEqual(expect.objectContaining({ signal: controller.signal }));
  });

  test('uses an explicit timeout override and forwards its signal to fetch', async () => {
    const { controller, timeout, init } = mockFetchAndTimeout();
    const timeoutMs = 1234;

    await callStsSecretCrud(STS_SECRET_CRUD_APPROVE_PATH, {}, { ctx: operator, timeoutMs });

    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(timeoutMs);
    expect(init()).toEqual(expect.objectContaining({ signal: controller.signal }));
  });
});

describe('callStsSecretCrud rejectedBySub opt-in', () => {
  const view = {
    id: '11111111-1111-4111-8111-111111111111',
    operation: 'create',
    folder: '/workloads/web',
    key: 'EXAMPLE_KEY',
    reasonCode: 'new_integration',
    ticketRef: 'PR#1',
    requesterSub: 'sub-requester',
    status: 'rejected',
    approver1Sub: null,
    approver2Sub: null,
    approvals: 0,
    slotExpiresAt: null,
    infisicalVersion: null,
    failureCode: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockFetchOk(payload: unknown) {
    mockMintAccountToken.mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    mockWorkloadToken.mockResolvedValue('workload-token');
    let capturedInit: RequestInit | undefined;
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedInit = init;
      return Response.json(payload);
    });
    return { fetchMock, init: () => capturedInit };
  }

  it('sends the include-rejected-by header and parses rejectedBySub from a new STS', async () => {
    const { fetchMock, init } = mockFetchOk({
      status: 'ok',
      requests: [{ ...view, rejectedBySub: 'sub-rejector' }],
    });
    const result = await callStsSecretCrud(
      '/v1/internal/secret-crud/requests/list',
      {},
      { ctx: operator }
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers(init()?.headers).get('x-sts-secret-crud-include-rejected-by')).toBe('1');
    expect(result.requests?.[0]?.rejectedBySub).toBe('sub-rejector');
  });

  it('parses a legacy response that omits rejectedBySub', async () => {
    mockFetchOk({ status: 'ok', requests: [view] });
    const result = await callStsSecretCrud(
      '/v1/internal/secret-crud/requests/list',
      {},
      { ctx: operator }
    );
    expect(result.requests?.[0]?.rejectedBySub).toBeUndefined();
    expect(result.requests?.[0]).not.toHaveProperty('rejectedBySub');
  });

  it('reuses one resolved credential pair across calls without re-minting', async () => {
    const { fetchMock } = mockFetchOk({ status: 'ok', entries: [] });
    const credentials = await resolveSecretCrudCredentials(operator);
    mockMintAccountToken.mockClear();
    mockWorkloadToken.mockClear();

    await callStsSecretCrud(
      '/v1/internal/secret-crud/dev-export',
      { folder: '/shared' },
      {
        credentials,
      }
    );
    await callStsSecretCrud(
      '/v1/internal/secret-crud/dev-export',
      { folder: '/workloads/web' },
      { credentials }
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(mockWorkloadToken).not.toHaveBeenCalled();
  });
});

import { STS_SECRET_CRUD_APPROVE_PATH } from '@kilocode/sts-contracts';

const mockMintAccountToken = jest.fn();
const mockWorkloadToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: () => ({
    client: { mintAccountToken: (...args: unknown[]) => mockMintAccountToken(...args) },
  }),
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

const approve = (approval: boolean, mintSession: RequestSessionMintSession | undefined) =>
  callStsSecretCrud(
    STS_SECRET_CRUD_APPROVE_PATH,
    { requestId: 'request-1', approvalNonce: 'nonce-1' },
    { session: mintSession, approval, confirmationCode: approval ? 'code-1' : undefined }
  );

describe('callStsSecretCrud staff token mint failures', () => {
  beforeEach(() => {
    mockMintAccountToken.mockReset();
    mockWorkloadToken.mockReset().mockResolvedValue('workload-token');
  });

  test('an approval mint refused on a live session means the confirmation expired', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(true, session)).rejects.toBeInstanceOf(StsConfirmationExpiredError);
  });

  test('a base-scope mint refused on a live session still asks for re-authentication', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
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
  ])('refuses %s before calling UTS', async (_label, mintSession) => {
    await expect(approve(true, mintSession)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
    expect(mockMintAccountToken).not.toHaveBeenCalled();
  });

  test('mints the staff token from the session the request already resolved', async () => {
    mockMintAccountToken.mockResolvedValue({ kind: 'ok', value: 'staff-token' });
    globalThis.fetch = jest.fn(async () => ({
      json: async () => ({ status: 'not_configured' }),
    })) as unknown as typeof fetch;
    await expect(approve(true, session)).rejects.toMatchObject({
      result: { status: 'not_configured' },
    });
    expect(mockMintAccountToken).toHaveBeenCalledWith('handle-1', {
      scope: 'sts:secret-crud.approve',
      confirmationCode: 'code-1',
    });
  });

  test('does not redeem a confirmation code when the STS workload mint fails', async () => {
    mockWorkloadToken.mockRejectedValueOnce(new Error('sts unavailable'));
    await expect(approve(true, session)).rejects.toMatchObject({
      result: { status: 'unavailable', retryAfterSeconds: 30 },
    });
    expect(mockMintAccountToken).not.toHaveBeenCalled();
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
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetchOk(payload: unknown) {
    mockMintAccountToken.mockResolvedValue({ kind: 'ok', value: 'staff-token' });
    mockWorkloadToken.mockResolvedValue('workload-token');
    let capturedInit: RequestInit | undefined;
    const fetchMock = jest.fn(async (_url: unknown, init?: RequestInit) => {
      capturedInit = init;
      return { json: async () => payload };
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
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
      { session }
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = init()?.headers as Record<string, string>;
    expect(headers['x-sts-secret-crud-include-rejected-by']).toBe('1');
    expect(result.requests?.[0]?.rejectedBySub).toBe('sub-rejector');
  });

  it('parses a legacy response that omits rejectedBySub', async () => {
    mockFetchOk({ status: 'ok', requests: [view] });
    const result = await callStsSecretCrud(
      '/v1/internal/secret-crud/requests/list',
      {},
      { session }
    );
    expect(result.requests?.[0]?.rejectedBySub).toBeUndefined();
    expect(result.requests?.[0]).not.toHaveProperty('rejectedBySub');
  });

  it('reuses one resolved credential pair across calls without re-minting', async () => {
    const { fetchMock } = mockFetchOk({ status: 'ok', entries: [] });
    const credentials = await resolveSecretCrudCredentials(session);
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

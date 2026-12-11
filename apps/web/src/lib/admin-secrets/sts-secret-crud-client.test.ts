import { STS_SECRET_CRUD_APPROVE_PATH } from '@kilocode/sts-contracts';

const mockMintAccountToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: async () => ({ utsBrowserSession: { handle: 'handle-1' } }),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: () => ({
    client: { mintAccountToken: (...args: unknown[]) => mockMintAccountToken(...args) },
  }),
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  localStsIssuer: () => 'http://localhost:8830',
  stsServiceToken: async () => 'workload-token',
  stsServiceTokenFrom: async () => 'workload-token',
}));

import {
  StsConfirmationExpiredError,
  StsStaffStepUpRequiredError,
  callStsSecretCrud,
} from './sts-secret-crud-client';

const approve = (approval: boolean) =>
  callStsSecretCrud(
    STS_SECRET_CRUD_APPROVE_PATH,
    { requestId: 'request-1', approvalNonce: 'nonce-1' },
    { approval, confirmationCode: approval ? 'code-1' : undefined }
  );

describe('callStsSecretCrud staff token mint failures', () => {
  beforeEach(() => mockMintAccountToken.mockReset());

  test('an approval mint refused on a live session means the confirmation expired', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(true)).rejects.toBeInstanceOf(StsConfirmationExpiredError);
  });

  test('a base-scope mint refused on a live session still asks for re-authentication', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(false)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
  });

  test('an ended session asks for re-authentication, even on an approval', async () => {
    mockMintAccountToken.mockResolvedValue({ kind: 'invalid_session' });
    await expect(approve(true)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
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
    const result = await callStsSecretCrud('/v1/internal/secret-crud/requests/list', {}, {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = init()?.headers as Record<string, string>;
    expect(headers['x-sts-secret-crud-include-rejected-by']).toBe('1');
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.requests?.[0]?.rejectedBySub).toBe('sub-rejector');
  });

  it('parses a legacy response that omits rejectedBySub', async () => {
    mockFetchOk({ status: 'ok', requests: [view] });
    const result = await callStsSecretCrud('/v1/internal/secret-crud/requests/list', {}, {});
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.requests?.[0]?.rejectedBySub).toBeUndefined();
    expect(result.requests?.[0]).not.toHaveProperty('rejectedBySub');
  });
});

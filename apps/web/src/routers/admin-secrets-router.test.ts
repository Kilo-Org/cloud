import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import type { User } from '@kilocode/db/schema';
import { StsSecretCrudError, callStsSecretCrud } from '@/lib/admin-secrets/sts-secret-crud-client';

jest.mock('@/lib/admin-secrets/sts-secret-crud-client', () => {
  const actual = jest.requireActual('@/lib/admin-secrets/sts-secret-crud-client');
  return { ...actual, callStsSecretCrud: jest.fn() };
});

const mockCall = jest.mocked(callStsSecretCrud);
const requestId = '11111111-1111-4111-8111-111111111111';
const slotToken = 's'.repeat(32);
const now = '2026-01-02T03:04:05.000Z';

function requestView(requesterSub: string) {
  return {
    id: requestId,
    operation: 'update' as const,
    folder: '/workloads/web',
    key: 'MY_KEY',
    reasonCode: 'config_fix' as const,
    ticketRef: 'PR#1',
    requesterSub,
    status: 'approved_awaiting_write' as const,
    approver1Sub: 'other-approver',
    approver2Sub: null,
    rejectedBySub: null,
    approvals: 1,
    slotExpiresAt: null,
    infisicalVersion: null,
    failureCode: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe('adminSecretsRouter', () => {
  let admin: User;

  beforeAll(async () => {
    admin = await insertTestUser({
      google_user_email: `admin-secrets-${Date.now()}@example.com`,
      is_admin: true,
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('opens a slot and retries once when an older STS refuses a slotless write', async () => {
    const results: SecretCrudResult[] = [
      { status: 'invalid_request' },
      { status: 'ok', slotToken, request: requestView(admin.id) },
      { status: 'ok', request: requestView(admin.id) },
    ];
    mockCall.mockImplementation(async () => {
      const next = results.shift();
      if (next === undefined) throw new Error('unexpected extra STS call');
      if (next.status === 'invalid_request') throw new StsSecretCrudError(next);
      return next;
    });
    const caller = await createSessionCallerForUser(admin.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: {
        handle: 'handle-1',
        expiresAt: 2_000_000_000,
        generation: 'generation-1',
        reservationLive: false,
        sso: null,
      },
    });

    await expect(
      caller.admin.secrets.executeWrite({
        requestId,
        value: 'blind-value',
        acknowledgeDuplicateOfShared: false,
      })
    ).resolves.toMatchObject({ id: requestId });

    expect(mockCall.mock.calls.map(([path]) => path)).toEqual([
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      STS_SECRET_CRUD_OPEN_SLOT_PATH,
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
    ]);
    expect(mockCall.mock.calls[0]?.[1]).toEqual({
      requestId,
      value: 'blind-value',
      acknowledgeDuplicateOfShared: false,
    });
    expect(mockCall.mock.calls[0]?.[2]).toMatchObject({
      session: { handle: 'handle-1', generation: 'generation-1' },
    });
    expect(mockCall.mock.calls[2]?.[1]).toMatchObject({ slotToken });
  });

  it('does not open a slot for a write that already carries one', async () => {
    mockCall.mockImplementation(async (_path, body) => {
      expect(body).toMatchObject({ slotToken });
      throw new StsSecretCrudError({ status: 'invalid_request' });
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.secrets.executeWrite({
        requestId,
        slotToken,
        value: 'blind-value',
        acknowledgeDuplicateOfShared: false,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'invalid_request' });

    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall.mock.calls[0]?.[0]).toBe(STS_SECRET_CRUD_EXECUTE_WRITE_PATH);
  });

  it('reports the viewer subject so the page gates the blind-write form', async () => {
    mockCall.mockResolvedValue({ status: 'ok', requests: [], activeHasMore: false });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.admin.secrets.listRequests({})).resolves.toMatchObject({
      viewerSub: admin.id,
      requests: [],
    });
  });
});

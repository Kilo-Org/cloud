import { admin_action_audit_logs } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq } from 'drizzle-orm';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  SECRET_CRUD_ROUTE_TIMEOUT_MS,
  STS_SECRET_CRUD_DEV_EXPORT_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
} from '@kilocode/sts-contracts';
import type { User } from '@kilocode/db/schema';
import {
  StsSecretCrudError,
  callStsSecretCrud,
  resolveSecretCrudCredentials,
} from '@/lib/admin-secrets/sts-secret-crud-client';

jest.mock('@/lib/admin-secrets/sts-secret-crud-client', () => {
  const actual = jest.requireActual('@/lib/admin-secrets/sts-secret-crud-client');
  return {
    ...actual,
    callStsSecretCrud: jest.fn(),
    resolveSecretCrudCredentials: jest
      .fn()
      .mockResolvedValue({ workloadToken: 'workload-token', staffToken: 'staff-token' }),
  };
});

const mockCall = jest.mocked(callStsSecretCrud);
const mockResolveCredentials = jest.mocked(resolveSecretCrudCredentials);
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

  it('executes a slotless blind write directly in one STS call', async () => {
    mockCall.mockResolvedValue({
      status: 'ok',
      version: 3,
      duplicateOfShared: false,
      request: requestView(admin.id),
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

    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall.mock.calls[0]?.[0]).toBe(STS_SECRET_CRUD_EXECUTE_WRITE_PATH);
    expect(mockCall.mock.calls[0]?.[1]).toEqual({
      requestId,
      value: 'blind-value',
      acknowledgeDuplicateOfShared: false,
    });
    expect(mockCall.mock.calls[0]?.[2]).toMatchObject({
      timeoutMs: SECRET_CRUD_ROUTE_TIMEOUT_MS.executeWrite,
      ctx: {
        user: { id: admin.id },
        utsBrowserSession: { handle: 'handle-1', generation: 'generation-1' },
      },
    });
    expect(mockCall.mock.calls[0]?.[2]?.secretCrudWrite).toEqual({
      request_id: requestId,
      // SHA-256 of the UTF-8 bytes of 'blind-value'.
      value_sha256: '6325f37d052be52770e7bfc614fcae481ef4f7bd175ccc93ec7400e6da37ab53',
    });
  });

  it('sends no write binding on executeDelete', async () => {
    mockCall.mockResolvedValue({
      status: 'ok',
      request: { ...requestView(admin.id), operation: 'delete' },
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.admin.secrets.executeDelete({ requestId })).resolves.toMatchObject({
      id: requestId,
    });

    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall.mock.calls[0]?.[0]).toBe(STS_SECRET_CRUD_EXECUTE_DELETE_PATH);
    expect(mockCall.mock.calls[0]?.[2]).not.toHaveProperty('secretCrudWrite');
  });

  it('maps decision_binding_mismatch refusals on executeWrite to FORBIDDEN', async () => {
    mockCall.mockRejectedValueOnce(
      new StsSecretCrudError({ status: 'refused', reason: 'decision_binding_mismatch' })
    );
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.secrets.executeWrite({
        requestId,
        value: 'blind-value',
        acknowledgeDuplicateOfShared: false,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'decision_binding_mismatch' });
  });

  it('forwards a carried slotToken and never retries a refused write', async () => {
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
    mockCall.mockResolvedValue({
      status: 'ok',
      requests: [],
      activeHasMore: false,
      activeCursor: null,
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.admin.secrets.listRequests({})).resolves.toMatchObject({
      viewerSub: admin.id,
      requests: [],
    });
  });
  async function devRevealRows() {
    return db
      .select({
        action: admin_action_audit_logs.action,
        metadata: admin_action_audit_logs.metadata,
      })
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, admin.id),
          eq(admin_action_audit_logs.action, 'secret_crud.dev_reveal')
        )
      );
  }

  async function clearDevRevealRows() {
    await db
      .delete(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, admin.id),
          eq(admin_action_audit_logs.action, 'secret_crud.dev_reveal')
        )
      );
  }

  it('exports each folder with one STS call and one audit row per folder', async () => {
    await clearDevRevealRows();
    mockCall.mockImplementation(async (_path, body) => ({
      status: 'ok',
      entries: [{ key: 'SHARED_KEY', value: `value-${String(body.folder)}` }],
    }));
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.secrets.devExport({ folders: ['/shared', '/workloads/web'] })
    ).resolves.toEqual({
      folders: [
        { folder: '/shared', entries: [{ key: 'SHARED_KEY', value: 'value-/shared' }] },
        {
          folder: '/workloads/web',
          entries: [{ key: 'SHARED_KEY', value: 'value-/workloads/web' }],
        },
      ],
    });

    expect(mockResolveCredentials).toHaveBeenCalledTimes(1);
    expect(mockCall).toHaveBeenCalledTimes(2);
    expect(mockCall.mock.calls.map(([, , options]) => options?.credentials)).toEqual([
      { workloadToken: 'workload-token', staffToken: 'staff-token' },
      { workloadToken: 'workload-token', staffToken: 'staff-token' },
    ]);
    expect(mockCall.mock.calls.map(([path]) => path)).toEqual([
      STS_SECRET_CRUD_DEV_EXPORT_PATH,
      STS_SECRET_CRUD_DEV_EXPORT_PATH,
    ]);
    expect(mockCall.mock.calls.map(([, body]) => body)).toEqual([
      { environment: 'dev', folder: '/shared' },
      { environment: 'dev', folder: '/workloads/web' },
    ]);
    const rows = await devRevealRows();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'secret_crud.dev_reveal',
          metadata: { folder: '/shared', count: 1 },
        }),
        expect.objectContaining({
          action: 'secret_crud.dev_reveal',
          metadata: { folder: '/workloads/web', count: 1 },
        }),
      ])
    );
  });

  it('rejects the whole export with no per-folder reveal audit rows when one folder fails', async () => {
    await clearDevRevealRows();
    mockCall.mockImplementation(async (_path, body) => {
      if (body.folder === '/workloads/api') {
        throw new StsSecretCrudError({ status: 'unavailable', retryAfterSeconds: 1 });
      }
      return { status: 'ok', entries: [{ key: 'KEY', value: 'value' }] };
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.secrets.devExport({ folders: ['/shared', '/workloads/api'] })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });

    // `adminProcedure` writes one failure row on throw; the handler must write zero folder rows.
    expect(await devRevealRows()).toEqual([
      { action: 'secret_crud.dev_reveal', metadata: { errorCode: 'INTERNAL_SERVER_ERROR' } },
    ]);
  });
});

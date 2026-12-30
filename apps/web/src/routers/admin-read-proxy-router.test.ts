import { db } from '@kilocode/web-shared/lib/drizzle';
import { admin_action_audit_logs, kilocode_users } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, inArray } from 'drizzle-orm';
import { createSessionCallerForUser } from '@/routers/test-utils';
import * as readProxyClient from '@/lib/internal-read-proxy/client';

const mockList = jest.fn();
const mockMint = jest.fn();
const mockRevoke = jest.fn();
const mockDeliver = jest.fn();

jest.mock('@/lib/internal-read-proxy/client', () => {
  const { InternalReadProxyClientError, InternalReadProxyStepUpRequiredError } = jest.requireActual<
    typeof readProxyClient
  >('@/lib/internal-read-proxy/client');
  return {
    InternalReadProxyStepUpRequiredError,
    InternalReadProxyClientError,
    listInternalReadProxyTokens: (...args: unknown[]) => mockList(...args),
    mintInternalReadProxyToken: (...args: unknown[]) => mockMint(...args),
    revokeInternalReadProxyToken: (...args: unknown[]) => mockRevoke(...args),
  };
});

jest.mock('@/lib/internal-read-proxy/revocation-outbox', () => ({
  deliverReadProxyRevocationRow: (...args: unknown[]) => mockDeliver(...args),
}));

const { InternalReadProxyClientError, InternalReadProxyStepUpRequiredError } = readProxyClient;

describe('admin.readProxy router', () => {
  const createdUserIds: string[] = [];

  async function createUser(overrides: Parameters<typeof insertTestUser>[0]) {
    const user = await insertTestUser(overrides);
    createdUserIds.push(user.id);
    return user;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(async () => {
    if (createdUserIds.length > 0) {
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
      createdUserIds.length = 0;
    }
  });

  it('refuses admins without can_use_internal_read_proxy permission', async () => {
    const plainAdmin = await createUser({ is_admin: true });
    const caller = await createSessionCallerForUser(plainAdmin.id);
    await expect(caller.admin.readProxy.listTokens({ service: 'db' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Internal read proxy permission required',
    });
  });

  it('mints a token with live permissionGeneration and maps step-up errors cleanly', async () => {
    const user = await createUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
      internal_read_proxy_generation: 4,
    });
    const rawToken = `kilo_irp_db_${'A'.repeat(43)}`;
    mockMint.mockResolvedValue({
      status: 'minted',
      token: rawToken,
      summary: {
        tokenId: '11111111-1111-4111-8111-111111111111',
        service: 'db',
        name: 'CLI debug',
        lastFour: 'AAAA',
        createdAt: '2026-12-10T00:00:00.000Z',
        expiresAt: '2026-12-17T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
      },
    });
    const caller = await createSessionCallerForUser(user.id);
    const res = await caller.admin.readProxy.mintToken({
      service: 'db',
      name: 'CLI debug',
      ttlDays: 7,
    });
    expect(res.token).toBe(rawToken);
    expect(res.summary.lastFour).toBe('AAAA');
    expect(mockMint).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: user.id }) }),
      { service: 'db', name: 'CLI debug', ttlDays: 7, permissionGeneration: 4 }
    );

    mockList.mockRejectedValueOnce(new InternalReadProxyStepUpRequiredError());
    await expect(caller.admin.readProxy.listTokens({ service: 'db' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'uts_step_up_required',
    });

    mockMint.mockResolvedValueOnce({ status: 'forbidden', reason: 'permission_missing' });
    await expect(
      caller.admin.readProxy.mintToken({ service: 'db', name: 'Denied', ttlDays: 7 })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'permission_missing',
    });
  });

  it('rejects unknown mint fields, including client-supplied permissionGeneration', async () => {
    const user = await createUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
      internal_read_proxy_generation: 4,
    });
    const caller = await createSessionCallerForUser(user.id);

    await expect(
      caller.admin.readProxy.mintToken({
        service: 'db',
        name: 'CLI debug',
        ttlDays: 7,
        extra: true,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.admin.readProxy.mintToken({
        service: 'db',
        name: 'CLI debug',
        ttlDays: 7,
        permissionGeneration: 999,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockMint).not.toHaveBeenCalled();
  });

  it('forwards allowedGrants for r2 and records them in the mint audit metadata', async () => {
    const user = await createUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
      internal_read_proxy_generation: 4,
    });
    const caller = await createSessionCallerForUser(user.id);
    const allowedGrants = [{ bucket: 'cloud-agent-runtime' as const, prefixes: ['releases/'] }];
    const tokenId = '33333333-3333-4333-8333-333333333333';
    mockMint.mockResolvedValue({
      status: 'minted',
      token: `kilo_irp_r2_${'B'.repeat(43)}`,
      summary: {
        tokenId,
        service: 'r2',
        name: 'R2 debug',
        lastFour: 'BBBB',
        createdAt: '2026-12-10T00:00:00.000Z',
        expiresAt: '2026-12-17T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
        allowedBuckets: ['cloud-agent-runtime'],
        allowedGrants,
      },
    });

    await caller.admin.readProxy.mintToken({
      service: 'r2',
      name: 'R2 debug',
      ttlDays: 7,
      allowedGrants,
    });
    expect(mockMint).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: user.id }) }),
      {
        service: 'r2',
        name: 'R2 debug',
        ttlDays: 7,
        allowedGrants,
        permissionGeneration: 4,
      }
    );

    const [auditRow] = await db
      .select({ metadata: admin_action_audit_logs.metadata })
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, user.id),
          eq(admin_action_audit_logs.target_id, tokenId)
        )
      );
    expect(auditRow?.metadata).toMatchObject({ allowedGrants });
  });

  it('rejects combined R2 scope inputs and allowedGrants on non-r2 services', async () => {
    const user = await createUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
    });
    const caller = await createSessionCallerForUser(user.id);
    const allowedGrants = [{ bucket: 'cloud-agent-runtime' as const, prefixes: ['releases/'] }];

    await expect(
      caller.admin.readProxy.mintToken({
        service: 'r2',
        name: 'R2 debug',
        ttlDays: 7,
        allowedBuckets: ['cloud-agent-runtime'],
        allowedGrants,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.admin.readProxy.mintToken({
        service: 'db',
        name: 'DB debug',
        ttlDays: 7,
        allowedGrants,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockMint).not.toHaveBeenCalled();
  });

  it('reports an unavailable list or revoke as safe to retry', async () => {
    const user = await createUser({ is_admin: true, can_use_internal_read_proxy: true });
    const caller = await createSessionCallerForUser(user.id);
    const cause = new InternalReadProxyClientError(503, 'unavailable', 'upstream');
    mockList.mockRejectedValueOnce(cause);
    mockRevoke.mockRejectedValueOnce(cause);
    const expected = {
      code: 'SERVICE_UNAVAILABLE',
      message: 'internal-read-proxy is temporarily unavailable; retrying is safe.',
      cause,
    };

    await expect(caller.admin.readProxy.listTokens()).rejects.toMatchObject(expected);
    await expect(
      caller.admin.readProxy.revokeToken({ tokenId: '22222222-2222-4222-8222-222222222222' })
    ).rejects.toMatchObject(expected);
  });

  it.each([
    {
      cause: new InternalReadProxyClientError(503, 'not_configured', 'not_configured'),
      message: 'internal-read-proxy is not configured.',
    },
    {
      cause: new InternalReadProxyClientError(503, 'unavailable', 'preflight'),
      message: 'Could not authenticate the mint request; no token was minted. Retrying is safe.',
    },
    {
      cause: new InternalReadProxyClientError(503, 'unavailable', 'upstream'),
      message:
        'internal-read-proxy did not confirm whether the token was minted. Refresh the token list and revoke any unclaimed token before retrying.',
    },
  ])('reports mint failures as: $message', async ({ cause, message }) => {
    const user = await createUser({ is_admin: true, can_use_internal_read_proxy: true });
    const caller = await createSessionCallerForUser(user.id);
    mockMint.mockRejectedValueOnce(cause);

    await expect(
      caller.admin.readProxy.mintToken({ service: 'db', name: 'CLI debug', ttlDays: 7 })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message, cause });
  });

  it('lists every service by default, refuses unknown services, and revokes in any service', async () => {
    const user = await createUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
      internal_read_proxy_generation: 2,
    });
    const caller = await createSessionCallerForUser(user.id);

    const context = expect.objectContaining({ user: expect.objectContaining({ id: user.id }) });
    mockList.mockResolvedValue({ status: 'listed', tokens: [] });
    await caller.admin.readProxy.listTokens();
    expect(mockList).toHaveBeenLastCalledWith(context, {});
    await caller.admin.readProxy.listTokens({ service: 'axiom' });
    expect(mockList).toHaveBeenLastCalledWith(context, { service: 'axiom' });
    await expect(caller.admin.readProxy.listTokens({ limit: 5 } as never)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockList).toHaveBeenCalledTimes(2);

    await expect(
      caller.admin.readProxy.mintToken({ service: 'unknown' as 'db', name: 'Unknown', ttlDays: 7 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockMint).not.toHaveBeenCalled();

    mockRevoke.mockResolvedValue({ status: 'revoked', revokedCount: 1 });
    const tokenId = '22222222-2222-4222-8222-222222222222';
    await caller.admin.readProxy.revokeToken({ tokenId, service: 'r2' });
    expect(mockRevoke).toHaveBeenLastCalledWith(context, { tokenId, service: 'r2' });
    await caller.admin.readProxy.revokeToken({ tokenId });
    expect(mockRevoke).toHaveBeenLastCalledWith(context, { tokenId });
    await expect(
      caller.admin.readProxy.revokeToken({ tokenId, extra: true } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockRevoke).toHaveBeenCalledTimes(2);
  });

  it('accepts canonical revocation reasons, defaults to permission_revoked, and rejects unknown reasons', async () => {
    const superadmin = await createUser({ is_admin: true, is_super_admin: true });
    const target = await createUser({ internal_read_proxy_generation: 3 });
    const caller = await createSessionCallerForUser(superadmin.id);
    mockDeliver.mockResolvedValue('delivered');

    const canonicalReasons = [
      'admin_demoted',
      'permission_revoked',
      'account_deleted',
      'account_blocked',
    ] as const;
    for (const [index, reason] of canonicalReasons.entries()) {
      const expectedGeneration = index + 4;
      await expect(
        caller.admin.readProxy.revokeAllForUser({
          targetUserId: target.id,
          reason,
        })
      ).resolves.toMatchObject({ targetGeneration: expectedGeneration, delivered: true });
      expect(mockDeliver).toHaveBeenLastCalledWith(
        expect.objectContaining({
          user_id: target.id,
          target_generation: expectedGeneration,
          reason,
        }),
        expect.any(Object)
      );
    }

    await expect(
      caller.admin.readProxy.revokeAllForUser({ targetUserId: target.id })
    ).resolves.toMatchObject({ targetGeneration: 8, delivered: true });
    expect(mockDeliver).toHaveBeenLastCalledWith(
      expect.objectContaining({
        user_id: target.id,
        target_generation: 8,
        reason: 'permission_revoked',
      }),
      expect.any(Object)
    );

    await expect(
      caller.admin.readProxy.revokeAllForUser({
        targetUserId: target.id,
        reason: 'unknown' as unknown as 'permission_revoked',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

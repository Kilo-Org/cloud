import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { inArray } from 'drizzle-orm';
import { createSessionCallerForUser } from '@/routers/test-utils';

const mockList = jest.fn();
const mockMint = jest.fn();
const mockRevoke = jest.fn();
const mockDrain = jest.fn();

jest.mock('@/lib/internal-read-proxy/client', () => {
  class InternalReadProxyStepUpRequiredError extends Error {
    constructor() {
      super('uts_step_up_required');
    }
  }
  class InternalReadProxyClientError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string) {
      super(code);
      this.status = status;
      this.code = code;
    }
  }
  return {
    InternalReadProxyStepUpRequiredError,
    InternalReadProxyClientError,
    listInternalReadProxyTokens: (...args: unknown[]) => mockList(...args),
    mintInternalReadProxyToken: (...args: unknown[]) => mockMint(...args),
    revokeInternalReadProxyToken: (...args: unknown[]) => mockRevoke(...args),
  };
});

jest.mock('@/lib/internal-read-proxy/revocation-outbox', () => ({
  drainPendingReadProxyRevocations: (...args: unknown[]) => mockDrain(...args),
}));

import { InternalReadProxyStepUpRequiredError } from '@/lib/internal-read-proxy/client';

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
      record: {
        id: '11111111-1111-4111-8111-111111111111',
        service: 'db',
        subject: user.id,
        name: 'CLI debug',
        tokenPrefix: 'kilo_irp_db_AAAA',
        permissionGeneration: 4,
        createdAtMs: 1000,
        expiresAtMs: 2000,
        revokedAtMs: null,
        lastUsedAtMs: null,
        queryCount: 0,
      },
    });
    const caller = await createSessionCallerForUser(user.id);
    const res = await caller.admin.readProxy.mintToken({
      service: 'db',
      name: 'CLI debug',
      ttlDays: 7,
    });
    expect(res.token).toBe(rawToken);
    expect(mockMint).toHaveBeenCalledWith({
      service: 'db',
      name: 'CLI debug',
      ttlDays: 7,
      permissionGeneration: 4,
    });

    mockList.mockRejectedValueOnce(new InternalReadProxyStepUpRequiredError());
    await expect(caller.admin.readProxy.listTokens({ service: 'db' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'uts_step_up_required',
    });
  });
});

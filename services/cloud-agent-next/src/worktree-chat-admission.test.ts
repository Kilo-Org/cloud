import type * as KilocodeDb from '@kilocode/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbState = vi.hoisted(() => ({
  principalLookups: 0,
  membershipLookups: 0,
  connectionStrings: [] as string[],
  principal: {
    id: 'user_worktree',
    apiTokenPepper: 'user-pepper',
    blockedAt: null as string | null,
    blockedReason: null as string | null,
    isBot: false,
  },
  membership: {
    id: 'membership-user',
    role: 'admin',
    organizationDeletedAt: null,
  } as { id: string; role: string; organizationDeletedAt: string | null } | null,
}));

vi.mock('@kilocode/db', async importOriginal => {
  const actual = await importOriginal<typeof KilocodeDb>();
  const fakeDb = {
    select() {
      return {
        from(table: unknown) {
          if (table === actual.kilocode_users) {
            return {
              where() {
                dbState.principalLookups += 1;
                return Promise.resolve([{ ...dbState.principal }]);
              },
            };
          }
          if (table === actual.organization_memberships) {
            return {
              innerJoin() {
                return {
                  where() {
                    dbState.membershipLookups += 1;
                    return Promise.resolve(
                      dbState.membership === null ? [] : [{ ...dbState.membership }]
                    );
                  },
                };
              },
            };
          }
          throw new Error('Unexpected table lookup');
        },
      };
    },
  };
  return {
    ...actual,
    getWorkerDb(connectionString: string) {
      dbState.connectionStrings.push(connectionString);
      return fakeDb;
    },
  };
});

import { createWorktreeChatAdmission } from './worktree-chat-admission.js';

const secret = 'runtime-admission-test-secret-at-least-32';
const connectionString = 'postgres://worktree-chat-admission';
const userId = 'user_worktree';
const organizationId = 'org';

function createAdmission() {
  return createWorktreeChatAdmission({
    userId,
    pepper: 'user-pepper',
    organizationId,
  });
}

function sealInput(overrides: { connectionString?: string } = {}) {
  return {
    secret,
    connectionString: overrides.connectionString ?? connectionString,
    resourceId: 'session',
    organizationId,
    environment: 'production' as const,
    audienceMode: 'per-destination' as const,
  };
}

describe('createWorktreeChatAdmission', () => {
  beforeEach(() => {
    dbState.principalLookups = 0;
    dbState.membershipLookups = 0;
    dbState.connectionStrings = [];
    dbState.principal = {
      id: userId,
      apiTokenPepper: 'user-pepper',
      blockedAt: null,
      blockedReason: null,
      isBot: false,
    };
    dbState.membership = {
      id: 'membership-user',
      role: 'admin',
      organizationDeletedAt: null,
    };
  });

  it('reuses the verified principal snapshot between admission re-check and sealing', async () => {
    const admission = createAdmission();
    await admission.assertStillAdmitted({ connectionString });
    const result = await admission.sealRuntimeAuthorization(sealInput());

    expect(dbState.principalLookups).toBe(1);
    expect(dbState.membershipLookups).toBe(1);
    expect(result.authorization).toMatchObject({
      userId,
      authorizationUserId: userId,
      organizationId,
      resourceId: 'session',
    });
    expect(result.tokens['kilo-api']).toBeTruthy();
  });

  it('falls back to a live principal lookup without a prior re-check or on a different connection', async () => {
    const direct = createAdmission();
    await direct.sealRuntimeAuthorization(sealInput());
    expect(dbState.principalLookups).toBe(1);

    dbState.principalLookups = 0;
    dbState.connectionStrings = [];
    const admission = createAdmission();
    await admission.assertStillAdmitted({ connectionString });
    await admission.sealRuntimeAuthorization(
      sealInput({ connectionString: 'postgres://other-connection' })
    );

    expect(dbState.principalLookups).toBe(2);
    expect(dbState.connectionStrings).toContain(connectionString);
    expect(dbState.connectionStrings).toContain('postgres://other-connection');
  });

  it('consumes the snapshot so a second seal reads the principal again', async () => {
    const admission = createAdmission();
    await admission.assertStillAdmitted({ connectionString });
    await admission.sealRuntimeAuthorization(sealInput());
    expect(dbState.principalLookups).toBe(1);

    await admission.sealRuntimeAuthorization(sealInput());
    expect(dbState.principalLookups).toBe(2);
  });

  it('clears any prior snapshot before a re-check that fails', async () => {
    const admission = createAdmission();
    await admission.assertStillAdmitted({ connectionString });
    expect(dbState.principalLookups).toBe(1);

    dbState.principal = { ...dbState.principal, blockedAt: '2026-01-01T00:00:00.000Z' };
    await expect(admission.assertStillAdmitted({ connectionString })).rejects.toThrow(
      'Invalid runtime admission'
    );

    dbState.principal = { ...dbState.principal, blockedAt: null };
    await admission.sealRuntimeAuthorization(sealInput());
    expect(dbState.principalLookups).toBe(3);
  });

  it('still enforces live organization membership when reusing the snapshot', async () => {
    dbState.membership = null;
    const admission = createAdmission();
    await admission.assertStillAdmitted({ connectionString });

    await expect(admission.sealRuntimeAuthorization(sealInput())).rejects.toThrow(
      'Invalid runtime admission'
    );
    expect(dbState.principalLookups).toBe(1);
    expect(dbState.membershipLookups).toBe(1);
  });
});

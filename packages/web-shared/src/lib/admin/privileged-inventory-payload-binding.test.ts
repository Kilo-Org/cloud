import { describe, expect, test } from '@jest/globals';
import {
  actionClassForRoute,
  derivedTargetForAdminProcedure,
} from '@kilocode/web-shared/lib/admin/privileged-inventory';

describe('step-up payload binding', () => {
  test('a secret-write proof for one value never covers another', () => {
    const derived = derivedTargetForAdminProcedure('admin.secrets.executeWrite');
    const base = { requestId: 'req-1', acknowledgeDuplicateOfShared: false };
    const first = derived?.id({ ...base, value: 'first secret' });
    const second = derived?.id({ ...base, value: 'second secret' });

    expect(first).toContain('req-1/value/');
    expect(second).toContain('req-1/value/');
    expect(first).not.toBe(second);
    expect(first).not.toContain('first secret');
    expect(
      derived?.id({ ...base, value: 'first secret', acknowledgeDuplicateOfShared: true })
    ).not.toBe(first);
    expect(derived?.id({ ...base, value: 'first secret' })).toBe(first);
  });

  test('a permissions proof binds the exact permission set and direction', () => {
    const permissions = derivedTargetForAdminProcedure('admin.users.setAdminPermissions');
    const grant = permissions?.id({
      userId: 'user-1',
      permissions: { canManageCredits: true, isSuperadmin: false },
    });
    const reordered = permissions?.id({
      userId: 'user-1',
      permissions: { isSuperadmin: false, canManageCredits: true },
    });
    const escalated = permissions?.id({
      userId: 'user-1',
      permissions: { canManageCredits: true, isSuperadmin: true },
    });

    expect(grant).toContain('user-1/permissions/');
    expect(reordered).toBe(grant);
    expect(escalated).not.toBe(grant);
    expect(permissions?.kind).toBe('user');

    const access = derivedTargetForAdminProcedure('admin.users.setPlatformAdminAccess');
    expect(access?.id({ userId: 'user-1', isAdmin: true })).not.toBe(
      access?.id({ userId: 'user-1', isAdmin: false })
    );
  });

  test('a CI-bot provisioning proof binds the limits and the overwrite flag', () => {
    const derived = derivedTargetForAdminProcedure('admin.internalBotUsers.provisionCiBots');
    const first = derived?.id({
      limits: [
        { bot: 'b-bot', dailyLimitUsd: 10 },
        { bot: 'a-bot', dailyLimitUsd: 5 },
      ],
      overwriteLimits: false,
    });
    const reordered = derived?.id({
      limits: [
        { bot: 'a-bot', dailyLimitUsd: 5 },
        { bot: 'b-bot', dailyLimitUsd: 10 },
      ],
    });
    const raised = derived?.id({
      limits: [
        { bot: 'a-bot', dailyLimitUsd: 500 },
        { bot: 'b-bot', dailyLimitUsd: 10 },
      ],
    });
    const overwrite = derived?.id({
      limits: [
        { bot: 'a-bot', dailyLimitUsd: 5 },
        { bot: 'b-bot', dailyLimitUsd: 10 },
      ],
      overwriteLimits: true,
    });

    expect(reordered).toBe(first);
    expect(raised).not.toBe(first);
    expect(overwrite).not.toBe(first);
  });

  test('malformed payloads name no target', () => {
    expect(
      derivedTargetForAdminProcedure('admin.secrets.executeWrite')?.id({ requestId: 'req-1' })
    ).toBeNull();
    expect(
      derivedTargetForAdminProcedure('admin.users.setAdminPermissions')?.id({
        userId: 'user-1',
        permissions: {},
      })
    ).toBeNull();
    expect(
      derivedTargetForAdminProcedure('admin.internalBotUsers.provisionCiBots')?.id({
        limits: [{ bot: 'a-bot', dailyLimitUsd: '5' }],
      })
    ).toBeNull();
  });
});

describe('unmatched privileged REST routes fail closed', () => {
  test('an unmatched write takes the operation policy, an unmatched read stays a read', () => {
    expect(
      actionClassForRoute({ surface: 'rest', route: '/admin/api/not-inventoried', method: 'POST' })
        .actionClass
    ).toBe('sensitive_write');
    expect(
      actionClassForRoute({ surface: 'rest', route: '/admin/api/not-inventoried', method: 'GET' })
        .actionClass
    ).toBe('platform_read');
  });
});

import { describe, expect, test } from '@jest/globals';
import {
  actionClassForRoute,
  derivedTargetForAdminProcedure,
  privilegedInventory,
  targetIdFieldForAdminProcedure,
  targetIdFromInput,
} from '@kilocode/web-shared/lib/admin/privileged-inventory';
import { isOperationStepUpClass } from '@kilocode/web-shared/lib/admin/step-up-policy';
import { supportEmergencyIssueTargetId } from '@kilocode/web-shared/lib/admin/support-access';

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

    const factory = (canAccessFactory: boolean) =>
      permissions?.id({ userId: 'user-1', permissions: { canAccessFactory } });
    expect(factory(true)).toContain('user-1/permissions/');
    expect(factory(false)).not.toBe(factory(true));
    expect(
      permissions?.id({
        userId: 'user-1',
        permissions: { canManageCredits: true, isSuperadmin: false, canAccessFactory: true },
      })
    ).not.toBe(grant);

    const access = derivedTargetForAdminProcedure('admin.users.setPlatformAdminAccess');
    expect(access?.id({ userId: 'user-1', isAdmin: true })).not.toBe(
      access?.id({ userId: 'user-1', isAdmin: false })
    );

    const kfactory = derivedTargetForAdminProcedure('admin.users.setKFactoryAccess');
    expect(kfactory?.kind).toBe('user');
    expect(kfactory?.id({ userId: 'user-1', canAccessFactory: true })).toContain(
      'user-1/canAccessFactory/'
    );
    expect(kfactory?.id({ userId: 'user-1', canAccessFactory: true })).not.toBe(
      kfactory?.id({ userId: 'user-1', canAccessFactory: false })
    );
    expect(kfactory?.id({ userId: 'user-1', canAccessFactory: true })).not.toBe(
      kfactory?.id({ userId: 'user-2', canAccessFactory: true })
    );
  });

  test('a read-proxy proof binds whole-bucket and prefix-scoped grants distinctly', () => {
    const derived = derivedTargetForAdminProcedure('admin.readProxy.mintToken');
    const wholeBucket = derived?.id({
      service: 'r2',
      allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [''] }],
    });
    const otherBucket = derived?.id({
      service: 'r2',
      allowedGrants: [{ bucket: 'other-bucket', prefixes: [''] }],
    });
    const prefixed = derived?.id({
      service: 'r2',
      allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: ['org/'] }],
    });

    expect(wholeBucket).toMatch(/^r2:grants\/[0-9a-f]{64};ttl=\d+d$/);
    expect(otherBucket).toMatch(/^r2:grants\/[0-9a-f]{64};ttl=\d+d$/);
    expect(prefixed).toMatch(/^r2:grants\/[0-9a-f]{64};ttl=\d+d$/);
    expect(otherBucket).not.toBe(wholeBucket);
    expect(prefixed).not.toBe(wholeBucket);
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

  test('a bulk pass refund proof binds the exact payload digest', () => {
    const derived = derivedTargetForAdminProcedure('admin.kiloPass.cancelAndRefundKiloPassBulk');
    const base = { passes: ['pass-1'], reason: 'customer request' };

    expect(derived?.kind).toBe('none');
    expect(derived?.id(base)).not.toBeNull();
    expect(derived?.id({ reason: 'customer request', passes: ['pass-1'] })).toBe(derived?.id(base));
    expect(derived?.id({ ...base, passes: ['pass-1', 'pass-2'] })).not.toBe(derived?.id(base));
    expect(derived?.id({ ...base, reason: 'chargeback' })).not.toBe(derived?.id(base));
    expect(derived?.id(undefined)).toBeNull();
    expect(derived?.id({})).toBeNull();
    expect(derived?.id(null)).toBeNull();
  });

  test('fieldless worker_admin mutations bind a canonical payload digest without leaking secret values', () => {
    const devWrite = derivedTargetForAdminProcedure('admin.secrets.devWrite');
    const writeBase = {
      operation: 'update',
      folder: '/workloads/web',
      key: 'API_KEY',
      value: 'super-secret-value',
    };
    const writeDigest = devWrite?.id(writeBase);
    expect(devWrite?.kind).toBe('none');
    expect(writeDigest).not.toBeNull();
    expect(writeDigest).not.toContain('super-secret-value');
    expect(
      devWrite?.id({
        value: 'super-secret-value',
        key: 'API_KEY',
        folder: '/workloads/web',
        operation: 'update',
      })
    ).toBe(writeDigest);
    expect(devWrite?.id({ ...writeBase, value: 'different-secret-value' })).not.toBe(writeDigest);
    expect(devWrite?.id({ ...writeBase, key: 'OTHER_KEY' })).not.toBe(writeDigest);
    expect(devWrite?.id({})).toBeNull();

    const devDelete = derivedTargetForAdminProcedure('admin.secrets.devDelete');
    const deleteDigest = devDelete?.id({ folder: '/workloads/web', key: 'API_KEY' });
    expect(devDelete?.kind).toBe('none');
    expect(deleteDigest).not.toBeNull();
    expect(devDelete?.id({ folder: '/workloads/web', key: 'OTHER_KEY' })).not.toBe(deleteDigest);

    const submitRequest = derivedTargetForAdminProcedure('admin.secrets.submitRequest');
    const submitBase = {
      operation: 'update',
      folder: '/workloads/web',
      key: 'API_KEY',
      reasonCode: 'config_fix',
      ticketRef: 'PR#1',
    };
    const submitDigest = submitRequest?.id(submitBase);
    expect(submitRequest?.kind).toBe('none');
    expect(submitDigest).not.toBeNull();
    expect(submitRequest?.id({ ...submitBase, key: 'OTHER_KEY' })).not.toBe(submitDigest);
  });

  test('every operation-class write in the inventory binds a payload or a target field', () => {
    const payload = {
      userId: 'user-1',
      organizationId: 'org-1',
      targetUserId: 'user-1',
      kilo_user_id: 'user-1',
      note_id: 'note-1',
      inventoryKeyId: 'key-1',
      requestId: 'req-1',
      tokenId: 'token-1',
      bot: 'bot-1',
      kid: 'kid-1',
      emails: ['recipient@example.com'],
      amountUsd: 10,
    };
    const operationEntries = privilegedInventory.filter(
      entry =>
        entry.surface === 'trpc' && entry.write !== undefined && isOperationStepUpClass(entry.write)
    );
    expect(operationEntries.length).toBeGreaterThan(0);

    const unbound: string[] = [];
    for (const entry of operationEntries) {
      const path = entry.route.endsWith('*')
        ? entry.route.replace(/\*$/, 'fixtureProcedure')
        : entry.route;
      const derived = derivedTargetForAdminProcedure(path);
      const derivedId = derived?.id(payload) ?? null;
      const field = targetIdFieldForAdminProcedure(path);
      const fieldId = targetIdFromInput(field, payload);
      if (derivedId === null && fieldId === null) unbound.push(path);
    }
    expect(unbound).toEqual([]);
  });

  test('emergency-issue derived target matches the shared proof target for default, explicit, and capped durations', () => {
    const derived = derivedTargetForAdminProcedure('admin.supportAccess.emergencyIssue');

    expect(supportEmergencyIssueTargetId('org-1')).toBe('org-1/duration/900s');
    expect(supportEmergencyIssueTargetId('org-1', 300)).toBe('org-1/duration/300s');
    expect(supportEmergencyIssueTargetId('org-1', 99999)).toBe('org-1/duration/900s');

    expect(derived?.id({ organizationId: 'org-1' })).toBe(supportEmergencyIssueTargetId('org-1'));
    expect(derived?.id({ organizationId: 'org-1', durationSeconds: 300 })).toBe(
      supportEmergencyIssueTargetId('org-1', 300)
    );
    expect(derived?.id({ organizationId: 'org-1', durationSeconds: 99999 })).toBe(
      supportEmergencyIssueTargetId('org-1', 99999)
    );
    expect(derived?.id({ organizationId: 'org-1', durationSeconds: 0 })).toBeNull();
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

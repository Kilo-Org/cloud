import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  spend_alert_settings,
  user_notification_preferences,
  user_push_tokens,
} from '@kilocode/db/schema';
import type { Organization, User } from '@kilocode/db/schema';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { RouterCaller } from '@/routers/router-test-caller';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type { spendAlertRouter as SpendAlertRouterType } from './spend-alert-router';
import type { userRouter as UserRouterType } from './user-router';

type TestCaller = {
  spendAlerts: RouterCaller<typeof SpendAlertRouterType>;
  user: RouterCaller<typeof UserRouterType>;
};
let createCallerForUser: (userId: string) => Promise<TestCaller>;

type MembershipRecorder = (run: () => Promise<unknown>) => Promise<unknown>;

type SpendAlertTestGlobals = typeof globalThis & {
  __spendAlertMembershipRecorder?: MembershipRecorder;
};

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembership>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRowsWithOrganization: jest.fn(
      (...args: Parameters<typeof actual.loadEffectiveMembershipRowsWithOrganization>) => {
        const run = () => actual.loadEffectiveMembershipRowsWithOrganization(...args);
        const recorder = (globalThis as SpendAlertTestGlobals).__spendAlertMembershipRecorder;
        return recorder ? recorder(run) : run();
      }
    ),
  };
});

type DbOperationKind = 'select' | 'transaction' | 'execute' | 'membership';

type DbOperationEvent = {
  kind: DbOperationKind;
  phase: 'start' | 'end';
  id: number;
  sequence: number;
};

function instrumentDb() {
  let nextId = 0;
  let sequence = 0;
  const events: DbOperationEvent[] = [];
  const selectCalls: unknown[][] = [];
  const originalSelect = db.select.bind(db);
  const originalTransaction = db.transaction.bind(db);
  const originalExecute = db.execute.bind(db);
  const previousMembershipRecorder = (globalThis as SpendAlertTestGlobals)
    .__spendAlertMembershipRecorder;

  const recordStart = (kind: DbOperationKind, id: number) => {
    events.push({ kind, phase: 'start', id, sequence: sequence++ });
  };
  const recordEnd = (kind: DbOperationKind, id: number) => {
    events.push({ kind, phase: 'end', id, sequence: sequence++ });
  };

  const selectSpy = jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
    const id = nextId++;
    selectCalls.push(args);
    recordStart('select', id);
    return (originalSelect as (...a: unknown[]) => unknown)(...args);
  }) as unknown as typeof db.select);

  (globalThis as SpendAlertTestGlobals).__spendAlertMembershipRecorder = async run => {
    const id = nextId++;
    recordStart('membership', id);
    try {
      return await run();
    } finally {
      recordEnd('membership', id);
    }
  };

  const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) => {
    const id = nextId++;
    recordStart('transaction', id);
    return (originalTransaction as (...a: unknown[]) => Promise<unknown>)(...args).finally(() => {
      recordEnd('transaction', id);
    });
  }) as unknown as typeof db.transaction);

  const executeSpy = jest.spyOn(db, 'execute').mockImplementation(((...args: unknown[]) => {
    const id = nextId++;
    recordStart('execute', id);
    return (originalExecute as (...a: unknown[]) => Promise<unknown>)(...args).finally(() => {
      recordEnd('execute', id);
    });
  }) as unknown as typeof db.execute);

  return {
    events,
    selectCalls,
    restore() {
      selectSpy.mockRestore();
      transactionSpy.mockRestore();
      executeSpy.mockRestore();
      (globalThis as SpendAlertTestGlobals).__spendAlertMembershipRecorder =
        previousMembershipRecorder;
    },
  };
}

type OperationInterval = { start: number; end: number };

function operationIntervals(
  events: DbOperationEvent[],
  kind: DbOperationKind
): OperationInterval[] {
  const starts = new Map<number, number>();
  const intervals: OperationInterval[] = [];
  for (const event of events) {
    if (event.kind !== kind) continue;
    if (event.phase === 'start') {
      starts.set(event.id, event.sequence);
    } else {
      const start = starts.get(event.id);
      if (start !== undefined) intervals.push({ start, end: event.sequence });
    }
  }
  return intervals;
}

function intervalsOverlap(a: OperationInterval, b: OperationInterval): boolean {
  return a.start < b.end && b.start < a.end;
}

function selectsScopedColumns(selectCalls: unknown[][], table: object): boolean {
  return selectCalls.some(([fields]) => {
    if (fields === null || typeof fields !== 'object') return false;
    return Object.values(fields as Record<string, unknown>).some(value => {
      if (value === null || typeof value !== 'object') return false;
      const column = value as { name?: unknown; table?: unknown };
      return column.table === table && column.name === 'name';
    });
  });
}

function selectsAnyColumnFrom(selectCalls: unknown[][], table: object): boolean {
  return selectCalls.some(([fields]) => {
    if (fields === null || typeof fields !== 'object') return false;
    return Object.values(fields as Record<string, unknown>).some(value => {
      if (value === null || typeof value !== 'object') return false;
      return (value as { table?: unknown }).table === table;
    });
  });
}

const VALID_RULES = [
  {
    kind: 'threshold' as const,
    enabled: true,
    threshold: 250,
    windowHours: 24 as const,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: true,
  },
  {
    kind: 'anomaly' as const,
    enabled: true,
    threshold: null,
    windowHours: null,
    multiplierBasisPoints: 300,
    emailEnabled: true,
    pushEnabled: false,
  },
];

type SignedCredentialScope = {
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

async function createScopedCaller(user: User, scope: SignedCredentialScope) {
  const [{ createCallerFactory, createTRPCRouter }, { spendAlertRouter }, { userRouter }] =
    await Promise.all([
      import('@kilocode/web-shared/lib/trpc/init'),
      import('./spend-alert-router'),
      import('./user-router'),
    ]);
  const testRouter = createTRPCRouter({ spendAlerts: spendAlertRouter, user: userRouter });
  return createCallerFactory(testRouter)({ user, ...scope });
}

describe('spendAlertRouter', () => {
  let owner: User;
  let billingManager: User;
  let member: User;
  let outsider: User;
  let organization: Organization;

  beforeAll(async () => {
    const [{ createTRPCRouter }, { createCallerForRouter }, { spendAlertRouter }, { userRouter }] =
      await Promise.all([
        import('@kilocode/web-shared/lib/trpc/init'),
        import('./router-test-caller'),
        import('./spend-alert-router'),
        import('./user-router'),
      ]);
    const testRouter = createTRPCRouter({ spendAlerts: spendAlertRouter, user: userRouter });
    createCallerForUser = (userId: string) => createCallerForRouter(testRouter, userId);
    const suffix = Date.now();
    owner = await insertTestUser({ google_user_email: `sa-rtr-owner-${suffix}@example.com` });
    billingManager = await insertTestUser({
      google_user_email: `sa-rtr-billing-${suffix}@example.com`,
    });
    member = await insertTestUser({ google_user_email: `sa-rtr-member-${suffix}@example.com` });
    outsider = await insertTestUser({ google_user_email: `sa-rtr-outsider-${suffix}@example.com` });

    organization = await createOrganization('Spend alert router org', owner.id);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organization.id, member.id, 'member');
  }, 30_000);

  afterAll(async () => {
    const userIds = [owner.id, billingManager.id, member.id, outsider.id];
    await db
      .delete(user_notification_preferences)
      .where(inArray(user_notification_preferences.user_id, userIds));
    await db.delete(user_push_tokens).where(inArray(user_push_tokens.user_id, userIds));
    // spend_alert_settings.organization_id cascades from the organization.
    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  it('rejects save from a member with FORBIDDEN', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.spendAlerts.save({
        organizationId: organization.id,
        enabled: true,
        rules: VALID_RULES,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects save from a caller with no organization access', async () => {
    const caller = await createCallerForUser(outsider.id);

    await expect(
      caller.spendAlerts.save({
        organizationId: organization.id,
        enabled: true,
        rules: VALID_RULES,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('lets a billing_manager save and read the organization settings back', async () => {
    const caller = await createCallerForUser(billingManager.id);

    const saved = await caller.spendAlerts.save({
      organizationId: organization.id,
      enabled: true,
      rules: VALID_RULES,
    });

    expect(saved).toMatchObject({
      scope: 'organization',
      scopeName: 'Spend alert router org',
      canManage: true,
      enabled: true,
      hasSettings: true,
    });
    expect(saved.rules?.find(rule => rule.kind === 'threshold')).toMatchObject({
      threshold: 250,
      windowHours: 24,
      pushEnabled: true,
      firing: false,
    });
    expect(saved.rules?.find(rule => rule.kind === 'anomaly')).toMatchObject({
      multiplierBasisPoints: 300,
      pushEnabled: false,
    });

    const fetched = await caller.spendAlerts.get({ organizationId: organization.id });
    expect(fetched).toMatchObject({
      enabled: true,
      hasSettings: true,
      canManage: true,
      scope: 'organization',
    });
    expect(fetched.spend).toBeDefined();

    // Saving a scope's push rules must not create or overwrite the caller's
    // viewer-global notification preference.
    const preferences = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, billingManager.id));
    expect(preferences).toEqual([]);
  });

  it('canonicalizes organization UUID casing into a single spend-alert scope', async () => {
    const suffix = Date.now();
    const casingOrganization = await createOrganization(
      `Spend alert UUID casing ${suffix}`,
      owner.id
    );
    const canonicalId = casingOrganization.id.toLowerCase();
    await addUserToOrganization(casingOrganization.id, billingManager.id, 'billing_manager');
    const caller = await createCallerForUser(billingManager.id);
    try {
      const uppercaseId = casingOrganization.id.toUpperCase();
      const mixedCaseId = casingOrganization.id
        .split('')
        .map((char, index) => (index % 2 === 0 ? char.toUpperCase() : char.toLowerCase()))
        .join('');

      await caller.spendAlerts.save({
        organizationId: uppercaseId,
        enabled: true,
        rules: VALID_RULES,
      });
      const saved = await caller.spendAlerts.save({
        organizationId: mixedCaseId,
        enabled: false,
        rules: [{ ...VALID_RULES[0], threshold: 500 }, VALID_RULES[1]],
      });
      expect(saved.enabled).toBe(false);
      expect(saved.hasSettings).toBe(true);

      const fetched = await caller.spendAlerts.get({
        organizationId: casingOrganization.id.toUpperCase(),
      });
      expect(fetched).toMatchObject({
        enabled: false,
        hasSettings: true,
        canManage: true,
        scope: 'organization',
      });

      const rows = await db
        .select({ scopeKey: spend_alert_settings.scope_key })
        .from(spend_alert_settings)
        .where(eq(spend_alert_settings.organization_id, canonicalId));
      expect(rows).toEqual([{ scopeKey: `org:${canonicalId}` }]);
    } finally {
      await db.delete(organizations).where(eq(organizations.id, casingOrganization.id));
    }
  });

  it('preserves a viewer’s notification opt-out when saving push rules', async () => {
    const caller = await createCallerForUser(billingManager.id);
    const save = (threshold: number) =>
      caller.spendAlerts.save({
        organizationId: organization.id,
        enabled: true,
        rules: [{ ...VALID_RULES[0], threshold }, VALID_RULES[1]],
      });

    await save(250);
    // The Notifications screen owns the per-viewer category.
    await caller.user.setNotificationPreferences({ spendAlerts: false });

    // A save with push still enabled must leave the caller's own category
    // where the Notifications screen put it and report effective push off.
    const saved = await save(300);
    expect(saved.pushCategoryEnabled).toBe(false);

    const [preference] = await db
      .select({ enabled: user_notification_preferences.spend_alerts_enabled })
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, billingManager.id));
    expect(preference?.enabled).toBe(false);
  });

  it('gives a member who may see the scope no settings payload and canManage false', async () => {
    const caller = await createCallerForUser(member.id);
    const instrumented = instrumentDb();
    let result!: Awaited<ReturnType<typeof caller.spendAlerts.get>>;
    try {
      result = await caller.spendAlerts.get({ organizationId: organization.id });
    } finally {
      instrumented.restore();
    }

    expect(result).toMatchObject({ scope: 'organization', canManage: false });
    expect(result.enabled).toBeUndefined();
    expect(result.hasSettings).toBeUndefined();
    expect(result.rules).toBeUndefined();
    expect(result.spend).toBeUndefined();
    expect(operationIntervals(instrumented.events, 'transaction')).toHaveLength(0);
  });

  it('resolves inherited scopeName without a standalone organizations lookup', async () => {
    const suffix = `${Date.now()}-inherited`;
    const parent = await createOrganization(`Spend alert parent ${suffix}`, owner.id);
    const child = await createOrganization(`Spend alert child ${suffix}`, null, false);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const inheritedBilling = await insertTestUser({
      google_user_email: `sa-rtr-inherited-${suffix}@example.com`,
    });
    await addUserToOrganization(parent.id, inheritedBilling.id, 'billing_manager');
    const caller = await createCallerForUser(inheritedBilling.id);

    try {
      const getInstrumented = instrumentDb();
      let fetched!: Awaited<ReturnType<typeof caller.spendAlerts.get>>;
      try {
        fetched = await caller.spendAlerts.get({ organizationId: child.id });
      } finally {
        getInstrumented.restore();
      }

      expect(fetched).toMatchObject({
        scope: 'organization',
        scopeName: `Spend alert child ${suffix}`,
        canManage: true,
      });
      expect(selectsScopedColumns(getInstrumented.selectCalls, organizations)).toBe(false);
      expect(selectsAnyColumnFrom(getInstrumented.selectCalls, user_notification_preferences)).toBe(
        false
      );
      expect(selectsAnyColumnFrom(getInstrumented.selectCalls, user_push_tokens)).toBe(false);

      const getMembership = operationIntervals(getInstrumented.events, 'membership');
      const getExecute = operationIntervals(getInstrumented.events, 'execute');
      const getTransactions = operationIntervals(getInstrumented.events, 'transaction');
      expect(getMembership).toHaveLength(1);
      expect(getExecute).toHaveLength(1);
      expect(getTransactions).toHaveLength(1);
      // The viewer push read overlaps organization access resolution and
      // starts before the settings transaction begins.
      expect(intervalsOverlap(getMembership[0], getExecute[0])).toBe(true);
      expect(getExecute[0].start).toBeLessThan(getTransactions[0].start);

      const saveInstrumented = instrumentDb();
      let saved!: Awaited<ReturnType<typeof caller.spendAlerts.save>>;
      try {
        saved = await caller.spendAlerts.save({
          organizationId: child.id,
          enabled: true,
          rules: VALID_RULES,
        });
      } finally {
        saveInstrumented.restore();
      }

      expect(saved).toMatchObject({
        scope: 'organization',
        scopeName: `Spend alert child ${suffix}`,
        canManage: true,
      });
      expect(selectsScopedColumns(saveInstrumented.selectCalls, organizations)).toBe(false);
      expect(
        selectsAnyColumnFrom(saveInstrumented.selectCalls, user_notification_preferences)
      ).toBe(false);
      expect(selectsAnyColumnFrom(saveInstrumented.selectCalls, user_push_tokens)).toBe(false);

      const saveTransactions = operationIntervals(saveInstrumented.events, 'transaction');
      const saveExecutes = operationIntervals(saveInstrumented.events, 'execute');
      expect(saveTransactions).toHaveLength(2);
      expect(saveExecutes).toHaveLength(1);
      // The write transaction commits before either read starts, and the
      // settings read overlaps the viewer push read.
      expect(saveTransactions[0].end).toBeLessThan(saveTransactions[1].start);
      expect(saveTransactions[0].end).toBeLessThan(saveExecutes[0].start);
      expect(intervalsOverlap(saveTransactions[1], saveExecutes[0])).toBe(true);
    } finally {
      await db
        .delete(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, inheritedBilling.id));
      await db.delete(user_push_tokens).where(eq(user_push_tokens.user_id, inheritedBilling.id));
      await db.delete(organizations).where(eq(organizations.id, child.id));
      await db.delete(organizations).where(eq(organizations.id, parent.id));
    }
  });

  it('reads viewer push status concurrently with settings reads in get and save', async () => {
    const caller = await createCallerForUser(owner.id);

    const getInstrumented = instrumentDb();
    try {
      await caller.spendAlerts.get({});
    } finally {
      getInstrumented.restore();
    }
    const getTransactions = operationIntervals(getInstrumented.events, 'transaction');
    const getExecutes = operationIntervals(getInstrumented.events, 'execute');
    expect(getTransactions).toHaveLength(1);
    expect(getExecutes).toHaveLength(1);
    expect(intervalsOverlap(getTransactions[0], getExecutes[0])).toBe(true);
    expect(selectsAnyColumnFrom(getInstrumented.selectCalls, user_notification_preferences)).toBe(
      false
    );
    expect(selectsAnyColumnFrom(getInstrumented.selectCalls, user_push_tokens)).toBe(false);

    const saveInstrumented = instrumentDb();
    try {
      await caller.spendAlerts.save({ enabled: true, rules: VALID_RULES });
    } finally {
      saveInstrumented.restore();
    }
    const saveTransactions = operationIntervals(saveInstrumented.events, 'transaction');
    const saveExecutes = operationIntervals(saveInstrumented.events, 'execute');
    expect(saveTransactions).toHaveLength(2);
    expect(saveExecutes).toHaveLength(1);
    expect(saveTransactions[0].end).toBeLessThan(saveTransactions[1].start);
    expect(saveTransactions[0].end).toBeLessThan(saveExecutes[0].start);
    expect(intervalsOverlap(saveTransactions[1], saveExecutes[0])).toBe(true);
  });

  it('saves and reads the personal scope for the caller alone', async () => {
    const caller = await createCallerForUser(owner.id);

    const saved = await caller.spendAlerts.save({ enabled: true, rules: VALID_RULES });

    expect(saved).toMatchObject({
      scope: 'personal',
      scopeName: owner.google_user_name,
      canManage: true,
      enabled: true,
      hasSettings: true,
    });

    const fetched = await caller.spendAlerts.get({});
    expect(fetched).toMatchObject({ scope: 'personal', enabled: true, hasSettings: true });
    expect(fetched.rules?.map(rule => rule.kind)).toEqual(['threshold', 'anomaly']);
  });

  it('rejects out-of-range thresholds and windows', async () => {
    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.spendAlerts.save({
        enabled: true,
        rules: [{ ...VALID_RULES[0], threshold: 1_000_001 }, VALID_RULES[1]],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.spendAlerts.save({
        enabled: true,
        rules: [{ ...VALID_RULES[0], windowHours: 12 as unknown as 24 }, VALID_RULES[1]],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.spendAlerts.save({
        enabled: true,
        rules: [{ ...VALID_RULES[0], threshold: 0 }, VALID_RULES[1]],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // A positive value below the floor rounds to a zero-microdollar threshold,
    // which fires on any spend and never clears.
    await expect(
      caller.spendAlerts.save({
        enabled: true,
        rules: [{ ...VALID_RULES[0], threshold: 0.000_000_1 }, VALID_RULES[1]],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('reports the push channel blocked until the viewer registers a device', async () => {
    const viewer = await insertTestUser({
      google_user_email: `sa-rtr-viewer-${Date.now()}@example.com`,
    });
    const caller = await createCallerForUser(viewer.id);

    const before = await caller.spendAlerts.get({});
    expect(before.pushChannelBlocked).toBe(true);

    await db
      .insert(user_push_tokens)
      .values({ user_id: viewer.id, token: `sa-rtr-token-${Date.now()}`, platform: 'ios' });

    const after = await caller.spendAlerts.get({});
    expect(after.pushChannelBlocked).toBe(false);

    await db.delete(user_push_tokens).where(eq(user_push_tokens.user_id, viewer.id));
  });

  it('rejects organization-bound credentials that omit organizationId before touching the database', async () => {
    for (const scope of [
      { signedOrganizationId: organization.id },
      { utsSignedOrganizationId: organization.id },
    ]) {
      const caller = await createScopedCaller(billingManager, scope);

      const getInstrumented = instrumentDb();
      try {
        await expect(caller.spendAlerts.get({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(getInstrumented.events).toHaveLength(0);
      } finally {
        getInstrumented.restore();
      }

      const saveInstrumented = instrumentDb();
      try {
        await expect(
          caller.spendAlerts.save({ enabled: false, rules: VALID_RULES })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(saveInstrumented.events).toHaveLength(0);
      } finally {
        saveInstrumented.restore();
      }
    }
  });

  it('rejects organization-bound credentials targeting another organization before touching the database', async () => {
    const otherOrganizationId = crypto.randomUUID();
    for (const scope of [
      { signedOrganizationId: organization.id },
      { utsSignedOrganizationId: organization.id },
    ]) {
      const caller = await createScopedCaller(billingManager, scope);

      const getInstrumented = instrumentDb();
      try {
        await expect(
          caller.spendAlerts.get({ organizationId: otherOrganizationId })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(getInstrumented.events).toHaveLength(0);
      } finally {
        getInstrumented.restore();
      }

      const saveInstrumented = instrumentDb();
      try {
        await expect(
          caller.spendAlerts.save({
            organizationId: otherOrganizationId,
            enabled: true,
            rules: VALID_RULES,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(saveInstrumented.events).toHaveLength(0);
      } finally {
        saveInstrumented.restore();
      }
    }
  });

  it('allows a matching signed organization scope for authorized billing roles', async () => {
    for (const scope of [
      { signedOrganizationId: organization.id },
      { utsSignedOrganizationId: organization.id },
    ]) {
      const caller = await createScopedCaller(billingManager, scope);

      const saved = await caller.spendAlerts.save({
        organizationId: organization.id.toUpperCase(),
        enabled: true,
        rules: VALID_RULES,
      });
      expect(saved).toMatchObject({ scope: 'organization', canManage: true });

      const fetched = await caller.spendAlerts.get({
        organizationId: organization.id.toUpperCase(),
      });
      expect(fetched).toMatchObject({ scope: 'organization', canManage: true });
    }
  });

  it('lets personal-only credentials use personal scope but rejects organization scope', async () => {
    const caller = await createScopedCaller(owner, { utsPersonalScopeOnly: true });

    await expect(caller.spendAlerts.get({ organizationId: organization.id })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(
      caller.spendAlerts.save({
        organizationId: organization.id,
        enabled: true,
        rules: VALID_RULES,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const saved = await caller.spendAlerts.save({ enabled: true, rules: VALID_RULES });
    expect(saved).toMatchObject({ scope: 'personal', canManage: true });
    await expect(caller.spendAlerts.get({})).resolves.toMatchObject({ scope: 'personal' });
  });
});

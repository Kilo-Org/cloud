/**
 * @jest-environment node
 */
import { PgDialect } from 'drizzle-orm/pg-core';
import { is, SQL } from 'drizzle-orm';
import type * as DrizzleOrm from 'drizzle-orm';
import { kilocode_users, user_auth_provider } from '@kilocode/db/schema';

type CapturedUpdate = {
  table: unknown;
  values: Record<string, unknown>;
  where: SQL | undefined;
};

type HeldMutationSpec = {
  subject: string;
  plan: (tx: unknown) => Promise<{ mutation: unknown[]; effects: readonly unknown[] } | null>;
  apply: (tx: unknown) => Promise<{ value: unknown; effects: readonly unknown[] }>;
};

const dialect = new PgDialect();
const capturedUpdates: CapturedUpdate[] = [];
const selectQueue: unknown[][] = [];
const txSelectQueue: unknown[][] = [];
const updateRowCountQueue: number[] = [];

const requiresHoldMock = jest.fn<Promise<boolean>, [string]>();
let runHeldMutationMock = jest.fn<Promise<unknown>, [HeldMutationSpec]>();
let enqueueUserAuthorityMock = jest.fn();
let withWebAuthorityWriterMock = jest.fn();
let resolveSsoPolicyMock = jest.fn();
let lockSsoDomainAuthoritiesMock = jest.fn();
let lockAndFindConflictingPrimaryMailboxMock = jest.fn();

function shiftQueue<T>(queue: T[], name: string): T {
  if (queue.length === 0) {
    throw new Error(`Unexpected empty mock queue: ${name}`);
  }
  const next = queue.shift();
  if (next === undefined) {
    throw new Error(`Unexpected undefined entry in mock queue: ${name}`);
  }
  return next;
}

function makeSelectChain(queue: unknown[][], name: string) {
  const nextResult = () => Promise.resolve(shiftQueue(queue, name));
  const chain: {
    from: () => typeof chain;
    where: () => typeof chain;
    orderBy: () => typeof chain;
    limit: () => Promise<unknown[]>;
    for: () => Promise<unknown[]>;
    then: Promise<unknown[]>['then'];
  } = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => nextResult(),
    for: () => nextResult(),
    then(onfulfilled, onrejected) {
      return nextResult().then(onfulfilled, onrejected);
    },
  };
  return chain;
}

function makeTx() {
  return {
    select: jest.fn(() => makeSelectChain(txSelectQueue, 'txSelectQueue')),
    update: jest.fn((table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where: SQL | undefined) => {
          capturedUpdates.push({ table, values, where });
          return { rowCount: shiftQueue(updateRowCountQueue, 'updateRowCountQueue') };
        },
      }),
    })),
  };
}

const dbMock = {
  select: jest.fn(() => makeSelectChain(selectQueue, 'selectQueue')),
  transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(makeTx())),
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const { sql } = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  return {
    get db() {
      return dbMock;
    },
    sql,
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  class WebAuthorityHoldUnavailable extends Error {
    constructor() {
      super('WebAuthorityHoldUnavailable');
      this.name = 'WebAuthorityHoldUnavailable';
    }
  }
  return {
    WebAuthorityHoldUnavailable,
    requiresWebAuthorityHold: (...args: [string]) => requiresHoldMock(...args),
    runHeldWebAuthorityMutation: (...args: [HeldMutationSpec]) => runHeldMutationMock(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-outbox', () => ({
  advanceOrganizationAuthorityVersion: jest.fn(),
  enqueueUserAuthority: (...args: unknown[]) => enqueueUserAuthorityMock(...args),
  membershipRemovedEvent: jest.fn(),
  primaryEmailAuthorityEvent: (email: string, actor: string) => ({
    kind: 'primary-email',
    body: { email, actor },
  }),
  withWebAuthorityWriter: (...args: unknown[]) => withWebAuthorityWriterMock(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-config', () => ({
  webAccountCopyEnabled: () => false,
}));

jest.mock('@kilocode/web-shared/lib/mailbox-claim', () => ({
  lockAndFindConflictingPrimaryMailbox: (...args: unknown[]) =>
    lockAndFindConflictingPrimaryMailboxMock(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => resolveSsoPolicyMock(...args),
  resolveSsoAuthorityForDomain: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/sso-domain-authority-lock', () => ({
  lockOrganizationHierarchyMutations: jest.fn(),
  lockSsoDomainAuthorities: (...args: unknown[]) => lockSsoDomainAuthoritiesMock(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  addUserToOrganization: jest.fn(),
  createOrganization: jest.fn(),
  lockOrganizationMembershipMutation: jest.fn(),
  markOrganizationAsDeleted: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
}));

jest.mock('@/lib/workos', () => ({
  getWorkOsClient: jest.fn(),
}));

jest.mock('@/lib/organizations/organization-hierarchy', () => ({
  createChildOrganization: jest.fn(),
}));

jest.mock('@/lib/integrations/github/review-repository-assignments', () => ({
  deleteGitHubReviewRepositoryAssignmentsForLeavingOrganization: jest.fn(),
}));

jest.mock('@/lib/integrations/github/review-family-cleanup', () => ({
  disconnectLeavingFamilyReviewLinks: jest.fn(),
}));

jest.mock('@/lib/organizations/organization-billing', () => ({
  syncOrganizationStripeRootMetadata: jest.fn(),
}));

jest.mock('@/lib/organizations/organization-member-removal', () => ({
  cleanupRemovedMemberInstances: jest.fn(),
  invalidateMemberSessionAccess: jest.fn(),
  organizationMembershipRemoval: jest.fn(),
  removeUserFromOrganization: jest.fn(),
}));

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: jest.fn(),
}));

jest.mock('@/lib/claude-billing/delete', () => ({
  cleanupRemovedClaudeProfilesForUser: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  createOrUpdateUser: jest.fn(),
  findUserByNormalizedEmail: jest.fn(),
}));

jest.mock('@/lib/scim/directory-verified-domains', () => ({
  dnsVerifiedDomains: jest.fn(),
  listVerifiedDomains: jest.fn(),
  VerifiedDomainLookupError: class extends Error {},
  VerifiedDomainOwnerMissingError: class extends Error {},
}));

import { upsertDirectoryUser } from './directory-sync';

function compileSql(expr: SQL | undefined) {
  if (!expr) return { sql: '', params: [] as unknown[] };
  return dialect.sqlToQuery(expr);
}

describe('SCIM directory-sync display_name_edited_at write-time guards', () => {
  beforeEach(() => {
    capturedUpdates.length = 0;
    selectQueue.length = 0;
    txSelectQueue.length = 0;
    updateRowCountQueue.length = 0;
    jest.clearAllMocks();

    requiresHoldMock.mockResolvedValue(false);
    runHeldMutationMock = jest.fn();
    enqueueUserAuthorityMock = jest.fn(async () => undefined);
    withWebAuthorityWriterMock = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(makeTx())
    );
    resolveSsoPolicyMock = jest.fn(async () => ({
      status: 'required',
      domains: ['acme.test'],
    }));
    lockSsoDomainAuthoritiesMock = jest.fn(async () => undefined);
    lockAndFindConflictingPrimaryMailboxMock = jest.fn(async () => null);
  });

  afterEach(() => {
    expect(selectQueue).toEqual([]);
    expect(txSelectQueue).toEqual([]);
    expect(updateRowCountQueue).toEqual([]);
  });

  test('guards name-only updates with display_name_edited_at IS NULL in WHERE', async () => {
    selectQueue.push([
      {
        id: 'user-1',
        email: 'ada@acme.test',
        name: 'Ada Byron',
        displayNameEditedAt: null,
      },
    ]);
    updateRowCountQueue.push(1);

    await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'ada@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(capturedUpdates).toHaveLength(1);
    const update = capturedUpdates[0];
    expect(update.table).toBe(kilocode_users);
    expect(update.values).toEqual({ google_user_name: 'Ada Lovelace' });

    const compiledWhere = compileSql(update.where);
    expect(compiledWhere.sql).toBe(
      '("kilocode_users"."id" = $1 and "kilocode_users"."display_name_edited_at" is null)'
    );
    expect(compiledWhere.params).toEqual(['user-1']);
    await expect(dbMock.transaction.mock.results[0].value).resolves.toBe(true);
  });

  test('handles name-only update returning rowCount 0 when concurrent edit wins', async () => {
    selectQueue.push([
      {
        id: 'user-1',
        email: 'ada@acme.test',
        name: 'Ada Byron',
        displayNameEditedAt: null,
      },
    ]);
    updateRowCountQueue.push(0);

    const result = await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'ada@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(result).toEqual({ id: 'user-1', created: false });
    expect(capturedUpdates).toHaveLength(1);
    const compiledWhere = compileSql(capturedUpdates[0].where);
    expect(compiledWhere.sql).toBe(
      '("kilocode_users"."id" = $1 and "kilocode_users"."display_name_edited_at" is null)'
    );
    expect(compiledWhere.params).toEqual(['user-1']);
    await expect(dbMock.transaction.mock.results[0].value).resolves.toBe(false);
    expect(enqueueUserAuthorityMock).not.toHaveBeenCalled();
  });

  test('skips name-only updates completely when display_name_edited_at is already set', async () => {
    selectQueue.push([
      {
        id: 'user-1',
        email: 'ada@acme.test',
        name: 'Ada Custom',
        displayNameEditedAt: '2026-12-17T19:00:00.000Z',
      },
    ]);

    const result = await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'ada@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(result).toEqual({ id: 'user-1', created: false });
    expect(capturedUpdates).toHaveLength(0);
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(withWebAuthorityWriterMock).not.toHaveBeenCalled();
    expect(runHeldMutationMock).not.toHaveBeenCalled();
  });

  test('guards google_user_name with CASE WHEN display_name_edited_at IS NULL on non-held mailbox moves', async () => {
    selectQueue.push(
      [
        {
          id: 'user-1',
          email: 'old@acme.test',
          name: 'Ada Byron',
          displayNameEditedAt: null,
        },
      ],
      [{ id: 'org-1', externalOrgId: 'workos_org_1' }]
    );
    updateRowCountQueue.push(1, 1);

    await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'new@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(capturedUpdates).toHaveLength(2);
    const [userUpdate, providerUpdate] = capturedUpdates;
    expect(userUpdate.table).toBe(kilocode_users);
    expect(userUpdate.values.google_user_email).toBe('new@acme.test');
    expect(userUpdate.values.normalized_email).toBe('new@acme.test');
    expect(userUpdate.values.email_domain).toBe('acme.test');

    const nameExpr = userUpdate.values.google_user_name;
    expect(is(nameExpr, SQL)).toBe(true);
    const compiledName = compileSql(nameExpr as SQL);
    expect(compiledName.sql).toBe(
      'case when "kilocode_users"."display_name_edited_at" is null then $1 else "kilocode_users"."google_user_name" end'
    );
    expect(compiledName.params).toEqual(['Ada Lovelace']);

    const compiledWhere = compileSql(userUpdate.where);
    expect(compiledWhere.sql).toBe('"kilocode_users"."id" = $1');
    expect(compiledWhere.params).toEqual(['user-1']);

    expect(providerUpdate.table).toBe(user_auth_provider);
    expect(providerUpdate.values).toEqual({ email: 'new@acme.test' });
    expect(enqueueUserAuthorityMock).toHaveBeenCalledTimes(1);
  });

  test('omits google_user_name on non-held mailbox moves when display_name_edited_at is already set', async () => {
    selectQueue.push(
      [
        {
          id: 'user-1',
          email: 'old@acme.test',
          name: 'Ada Custom',
          displayNameEditedAt: '2026-12-17T19:00:00.000Z',
        },
      ],
      [{ id: 'org-1', externalOrgId: 'workos_org_1' }]
    );
    updateRowCountQueue.push(1, 1);

    await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'new@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(capturedUpdates).toHaveLength(2);
    const [userUpdate, providerUpdate] = capturedUpdates;
    expect(userUpdate.table).toBe(kilocode_users);
    expect(userUpdate.values.google_user_email).toBe('new@acme.test');
    expect(userUpdate.values.normalized_email).toBe('new@acme.test');
    expect(userUpdate.values.email_domain).toBe('acme.test');
    expect('google_user_name' in userUpdate.values).toBe(false);
    expect(providerUpdate.table).toBe(user_auth_provider);
    expect(providerUpdate.values).toEqual({ email: 'new@acme.test' });
    expect(enqueueUserAuthorityMock).toHaveBeenCalledTimes(1);
  });

  test('respects display_name_edited_at from locked re-read on held mailbox moves when edited concurrently', async () => {
    requiresHoldMock.mockResolvedValue(true);
    selectQueue.push(
      [
        {
          id: 'user-1',
          email: 'old@acme.test',
          name: 'Ada Byron',
          displayNameEditedAt: null,
        },
      ],
      [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
      [{ domain: 'acme.test' }]
    );
    updateRowCountQueue.push(1, 1);

    const plannedMutations: unknown[][] = [];
    runHeldMutationMock = jest.fn(async (spec: HeldMutationSpec) => {
      const tx = makeTx();
      txSelectQueue.push(
        [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
        [{ domain: 'acme.test' }],
        [{ domain: 'acme.test' }],
        [
          {
            email: 'old@acme.test',
            name: 'Ada Custom',
            displayNameEditedAt: '2026-12-17T20:00:00.000Z',
          },
        ]
      );
      const plan = await spec.plan(tx);
      if (plan) plannedMutations.push(plan.mutation);
      const applied = await spec.apply(tx);
      return applied.value;
    });

    await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'new@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(plannedMutations).toHaveLength(1);
    expect(plannedMutations[0].at(-1)).toBe('Ada Lovelace');

    expect(capturedUpdates).toHaveLength(2);
    const [userUpdate, providerUpdate] = capturedUpdates;
    expect(userUpdate.table).toBe(kilocode_users);
    expect(userUpdate.values.google_user_email).toBe('new@acme.test');
    expect('google_user_name' in userUpdate.values).toBe(false);
    expect(providerUpdate.table).toBe(user_auth_provider);
    expect(providerUpdate.values).toEqual({ email: 'new@acme.test' });
  });

  test('keeps held mutation digest stable while omitting google_user_name when display_name_edited_at changes between reserve and commit plans', async () => {
    requiresHoldMock.mockResolvedValue(true);
    selectQueue.push(
      [
        {
          id: 'user-1',
          email: 'old@acme.test',
          name: 'Ada Byron',
          displayNameEditedAt: null,
        },
      ],
      [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
      [{ domain: 'acme.test' }]
    );
    updateRowCountQueue.push(1, 1);

    const plannedMutations: unknown[][] = [];
    runHeldMutationMock = jest.fn(async (spec: HeldMutationSpec) => {
      const tx1 = makeTx();
      txSelectQueue.push(
        [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
        [{ domain: 'acme.test' }],
        [{ domain: 'acme.test' }],
        [
          {
            email: 'old@acme.test',
            name: 'Ada Byron',
            displayNameEditedAt: null,
          },
        ]
      );
      const firstPlan = await spec.plan(tx1);
      if (firstPlan) plannedMutations.push(firstPlan.mutation);

      const tx2 = makeTx();
      txSelectQueue.push(
        [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
        [{ domain: 'acme.test' }],
        [{ domain: 'acme.test' }],
        [
          {
            email: 'old@acme.test',
            name: 'Ada Custom',
            displayNameEditedAt: '2026-12-17T20:05:00.000Z',
          },
        ]
      );
      const secondPlan = await spec.plan(tx2);
      if (secondPlan) plannedMutations.push(secondPlan.mutation);

      const applied = await spec.apply(tx2);
      return applied.value;
    });

    await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'new@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(plannedMutations).toHaveLength(2);
    expect(plannedMutations[0].at(-1)).toBe('Ada Lovelace');
    expect(plannedMutations[1].at(-1)).toBe('Ada Lovelace');
    expect(plannedMutations[0]).toEqual(plannedMutations[1]);

    expect(capturedUpdates).toHaveLength(2);
    const [userUpdate, providerUpdate] = capturedUpdates;
    expect(userUpdate.table).toBe(kilocode_users);
    expect(userUpdate.values.google_user_email).toBe('new@acme.test');
    expect('google_user_name' in userUpdate.values).toBe(false);
    expect(providerUpdate.table).toBe(user_auth_provider);
    expect(providerUpdate.values).toEqual({ email: 'new@acme.test' });
  });

  test('writes guarded google_user_name on held mailbox move when locked re-read shows unedited display name', async () => {
    requiresHoldMock.mockResolvedValue(true);
    selectQueue.push(
      [
        {
          id: 'user-1',
          email: 'old@acme.test',
          name: 'Ada Byron',
          displayNameEditedAt: null,
        },
      ],
      [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
      [{ domain: 'acme.test' }]
    );
    updateRowCountQueue.push(1, 1);

    const plannedMutations: unknown[][] = [];
    runHeldMutationMock = jest.fn(async (spec: HeldMutationSpec) => {
      const tx = makeTx();
      txSelectQueue.push(
        [{ id: 'org-1', externalOrgId: 'workos_org_1' }],
        [{ domain: 'acme.test' }],
        [{ domain: 'acme.test' }],
        [
          {
            email: 'old@acme.test',
            name: 'Ada Byron',
            displayNameEditedAt: null,
          },
        ]
      );
      const plan = await spec.plan(tx);
      if (plan) plannedMutations.push(plan.mutation);
      const applied = await spec.apply(tx);
      return applied.value;
    });

    await upsertDirectoryUser('dir_user_1', {
      directoryId: 'dir_1',
      email: 'new@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });

    expect(plannedMutations).toHaveLength(1);
    expect(plannedMutations[0].at(-1)).toBe('Ada Lovelace');

    expect(capturedUpdates).toHaveLength(2);
    const [userUpdate] = capturedUpdates;
    expect(userUpdate.table).toBe(kilocode_users);
    const nameExpr = userUpdate.values.google_user_name;
    expect(is(nameExpr, SQL)).toBe(true);
    const compiledName = compileSql(nameExpr as SQL);
    expect(compiledName.sql).toBe(
      'case when "kilocode_users"."display_name_edited_at" is null then $1 else "kilocode_users"."google_user_name" end'
    );
    expect(compiledName.params).toEqual(['Ada Lovelace']);
  });
});

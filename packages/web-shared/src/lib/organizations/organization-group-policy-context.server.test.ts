// @jest-needs-db
import * as schema from '@kilocode/db/schema';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn(), transaction: jest.fn() },
  readDb: { select: jest.fn(), transaction: jest.fn() },
}));

import { getOrganizationGroupPolicyContext } from './organization-group-policy-context.server';

type MockClient = { select: jest.Mock; transaction: jest.Mock };

const primary = db as unknown as MockClient;
const replica = readDb as unknown as MockClient;

const organizationId = '00000000-0000-0000-0000-000000000001';
const userId = 'user-1';

const organization = {
  id: organizationId,
  name: 'Test Org',
  deleted_at: null,
  plan: 'enterprise',
  settings: {},
};

const settings = {
  organization_id: organizationId,
  default_policies: [{ type: 'model_access', data: { mode: 'all' } }],
  policy_revision: 4,
};

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    organization,
    settings,
    membershipUserId: userId,
    groupId: '00000000-0000-0000-0000-000000000002',
    groupPolicies: [{ type: 'model_access', data: { mode: 'none' } }],
    ...overrides,
  };
}

function useRows(client: MockClient, rows: readonly Record<string, unknown>[]) {
  const query = {
    from: jest.fn(),
    leftJoin: jest.fn(),
    then: (
      onFulfilled: (value: readonly Record<string, unknown>[]) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) => Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  query.from.mockReturnValue(query);
  query.leftJoin.mockReturnValue(query);
  client.select.mockReturnValue(query);
  return query;
}

async function expectTrpcError(promise: Promise<unknown>, code: string, message: string) {
  await expect(promise).rejects.toMatchObject({ code, message });
}

describe('getOrganizationGroupPolicyContext', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads the whole context in one snapshot query directly on the primary client', async () => {
    const query = useRows(primary, [
      snapshot(),
      snapshot({
        groupId: '00000000-0000-0000-0000-000000000003',
        groupPolicies: [{ type: 'model_access', data: { mode: 'all' } }],
      }),
    ]);

    const context = await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'member', kiloUserId: userId },
    });

    expect(primary.transaction).not.toHaveBeenCalled();
    expect(primary.select).toHaveBeenCalledTimes(1);
    expect(query.from).toHaveBeenCalledTimes(1);
    expect(query.leftJoin).toHaveBeenCalledTimes(5);
    expect(replica.select).not.toHaveBeenCalled();
    expect(replica.transaction).not.toHaveBeenCalled();
    expect(context).toEqual({
      organization,
      defaultPolicies: [{ type: 'model_access', data: { mode: 'all' } }],
      groups: [
        {
          id: '00000000-0000-0000-0000-000000000002',
          policies: [{ type: 'model_access', data: { mode: 'none' } }],
        },
        {
          id: '00000000-0000-0000-0000-000000000003',
          policies: [{ type: 'model_access', data: { mode: 'all' } }],
        },
      ],
      policyRevision: 4,
    });
  });

  it('uses the provided transaction client and ignores fromDb', async () => {
    const tx = { select: jest.fn(), transaction: jest.fn() } as unknown as MockClient;
    useRows(tx, [snapshot({ membershipUserId: null, groupId: null })]);
    useRows(replica, [snapshot({ organization: null })]);

    const context = await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'defaultAccess' },
      organization: organization as never,
      tx: tx as never,
      fromDb: replica as never,
    });

    expect(tx.select).toHaveBeenCalledTimes(1);
    expect(tx.transaction).not.toHaveBeenCalled();
    expect(primary.select).not.toHaveBeenCalled();
    expect(replica.select).not.toHaveBeenCalled();
    expect(context.organization).toBe(organization);
    expect(context.groups).toEqual([]);
  });

  it('uses fromDb directly when no transaction is provided', async () => {
    useRows(replica, [snapshot({ membershipUserId: null, groupId: null })]);

    await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'defaultAccess' },
      fromDb: replica as never,
    });

    expect(replica.transaction).not.toHaveBeenCalled();
    expect(replica.select).toHaveBeenCalledTimes(1);
    expect(primary.select).not.toHaveBeenCalled();
    expect(primary.transaction).not.toHaveBeenCalled();
  });

  it('routes through createReadDb directly to the request-selected replica without a transaction', async () => {
    const { createReadDb, selectReplicaIndex } = jest.requireActual<typeof DrizzleModule>(
      '@kilocode/web-shared/lib/drizzle'
    );
    const replicaA = { select: jest.fn(), transaction: jest.fn() } as unknown as MockClient;
    const replicaB = { select: jest.fn(), transaction: jest.fn() } as unknown as MockClient;
    useRows(replicaA, [snapshot({ membershipUserId: null, groupId: null })]);
    useRows(replicaB, [
      snapshot({
        settings: { ...settings, policy_revision: 9 },
        membershipUserId: null,
        groupId: null,
      }),
    ]);

    const ipForReplicaB = Array.from({ length: 50 }, (_, i) => `198.51.100.${i}`).find(
      candidate => selectReplicaIndex(candidate, 2, -1) === 1
    );
    expect(ipForReplicaB).toBeDefined();

    const contextSymbol = Symbol.for('@vercel/request-context');
    const globalWithContext = globalThis as typeof globalThis & {
      [contextSymbol]?: { get: () => { headers?: Record<string, string> } };
    };
    const previousContext = globalWithContext[contextSymbol];
    globalWithContext[contextSymbol] = {
      get: () => ({ headers: { 'x-real-ip': ipForReplicaB! } }),
    };
    try {
      const routedReadDb = createReadDb([replicaA as never, replicaB as never]);
      const context = await getOrganizationGroupPolicyContext({
        organizationId,
        subject: { type: 'defaultAccess' },
        fromDb: routedReadDb,
      });

      expect(replicaB.select).toHaveBeenCalledTimes(1);
      expect(replicaB.transaction).not.toHaveBeenCalled();
      expect(replicaA.select).not.toHaveBeenCalled();
      expect(replicaA.transaction).not.toHaveBeenCalled();
      expect(context.policyRevision).toBe(9);
    } finally {
      if (previousContext === undefined) {
        delete globalWithContext[contextSymbol];
      } else {
        globalWithContext[contextSymbol] = previousContext;
      }
    }
  });

  it('returns canonical defaults and no groups without a settings row', async () => {
    useRows(primary, [
      snapshot({
        settings: null,
        membershipUserId: null,
        groupId: null,
        groupPolicies: null,
      }),
    ]);

    const context = await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'defaultAccess' },
    });

    expect(context.defaultPolicies).toEqual([{ type: 'model_access', data: { mode: 'all' } }]);
    expect(context.policyRevision).toBe(0);
    expect(context.groups).toEqual([]);
  });

  it('allows an authorized non-member to read organization-level policy without groups', async () => {
    useRows(primary, [snapshot({ membershipUserId: null, groupId: null, groupPolicies: null })]);

    const context = await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'member', kiloUserId: userId, allowNonMember: true },
    });

    expect(context.groups).toEqual([]);
    expect(context.defaultPolicies).toEqual([{ type: 'model_access', data: { mode: 'all' } }]);
    expect(context.policyRevision).toBe(4);
  });

  it('rejects a non-member without allowNonMember', async () => {
    useRows(primary, [snapshot({ membershipUserId: null, groupId: null })]);

    await expectTrpcError(
      getOrganizationGroupPolicyContext({
        organizationId,
        subject: { type: 'member', kiloUserId: userId },
      }),
      'UNAUTHORIZED',
      'You do not have direct access to this organization'
    );
  });

  it('fails closed when the organization is missing or soft-deleted', async () => {
    useRows(primary, [snapshot({ organization: null, membershipUserId: null })]);

    await expectTrpcError(
      getOrganizationGroupPolicyContext({
        organizationId,
        subject: { type: 'defaultAccess' },
      }),
      'NOT_FOUND',
      'Organization not found'
    );
  });

  it('validates a preloaded organization before querying the database', async () => {
    await expectTrpcError(
      getOrganizationGroupPolicyContext({
        organizationId,
        subject: { type: 'defaultAccess' },
        organization: { ...organization, id: '00000000-0000-0000-0000-000000000099' } as never,
      }),
      'INTERNAL_SERVER_ERROR',
      'Organization group policy context received a mismatched organization'
    );
    await expectTrpcError(
      getOrganizationGroupPolicyContext({
        organizationId,
        subject: { type: 'defaultAccess' },
        organization: { ...organization, deleted_at: '2026-01-01T00:00:00.000Z' } as never,
      }),
      'NOT_FOUND',
      'Organization not found'
    );

    expect(primary.select).not.toHaveBeenCalled();
    expect(primary.transaction).not.toHaveBeenCalled();
    expect(replica.select).not.toHaveBeenCalled();
    expect(replica.transaction).not.toHaveBeenCalled();
  });

  describe('against PostgreSQL', () => {
    const actualDrizzle = jest.requireActual<typeof DrizzleModule>(
      '@kilocode/web-shared/lib/drizzle'
    );
    const createdOrganizationIds: string[] = [];

    function createStatementCountingDb(statements: string[]): typeof actualDrizzle.db {
      const recordQuery = (args: unknown[]) => {
        const first = args[0];
        const text =
          typeof first === 'string'
            ? first
            : first &&
                typeof first === 'object' &&
                'text' in first &&
                typeof first.text === 'string'
              ? first.text
              : '';
        if (text) statements.push(text.trim());
      };

      const countingPool = new Proxy(actualDrizzle.pool, {
        get(target, property) {
          if (property === 'query') {
            return (...args: unknown[]) => {
              recordQuery(args);
              return Reflect.apply(target.query as (...a: unknown[]) => unknown, target, args);
            };
          }
          if (property === 'connect') {
            return async (...args: unknown[]) => {
              const client = await Reflect.apply(
                target.connect as (...a: unknown[]) => Promise<unknown>,
                target,
                args
              );
              return new Proxy(client as object, {
                get(clientTarget, clientProperty) {
                  if (clientProperty === 'query') {
                    return (...queryArgs: unknown[]) => {
                      recordQuery(queryArgs);
                      return Reflect.apply(
                        (clientTarget as { query: (...a: unknown[]) => unknown }).query,
                        clientTarget,
                        queryArgs
                      );
                    };
                  }
                  const value: unknown = Reflect.get(clientTarget, clientProperty, clientTarget);
                  return typeof value === 'function' ? value.bind(clientTarget) : value;
                },
              });
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      return drizzle(countingPool, { schema }) as unknown as typeof actualDrizzle.db;
    }

    async function seedOrganizationFixture(memberUserId: string) {
      const [createdOrg] = await actualDrizzle.db
        .insert(schema.organizations)
        .values({ name: `Policy Context Test ${crypto.randomUUID()}`, plan: 'enterprise' })
        .returning();
      createdOrganizationIds.push(createdOrg.id);

      await actualDrizzle.db.insert(schema.organization_memberships).values({
        organization_id: createdOrg.id,
        kilo_user_id: memberUserId,
        role: 'member',
      });

      const [group] = await actualDrizzle.db
        .insert(schema.organization_groups)
        .values({
          organization_id: createdOrg.id,
          name: 'Engineering',
          policies: [{ type: 'model_access', data: { mode: 'none' } }],
        })
        .returning();

      await actualDrizzle.db.insert(schema.organization_group_memberships).values({
        organization_id: createdOrg.id,
        group_id: group.id,
        kilo_user_id: memberUserId,
      });

      await actualDrizzle.db.insert(schema.organization_group_policy_settings).values({
        organization_id: createdOrg.id,
        default_policies: [{ type: 'model_access', data: { mode: 'all' } }],
        policy_revision: 1,
      });

      return { organization: createdOrg, group };
    }

    afterEach(async () => {
      for (const id of createdOrganizationIds.splice(0).toReversed()) {
        await actualDrizzle.db
          .delete(schema.organization_memberships)
          .where(eq(schema.organization_memberships.organization_id, id));
        await actualDrizzle.db.delete(schema.organizations).where(eq(schema.organizations.id, id));
      }
    });

    it('executes one SELECT without BEGIN or COMMIT when tx is omitted', async () => {
      const memberUserId = `policy-context-member-${crypto.randomUUID()}`;
      const { organization: seededOrg, group } = await seedOrganizationFixture(memberUserId);
      const statements: string[] = [];
      const countingDb = createStatementCountingDb(statements);

      const context = await getOrganizationGroupPolicyContext({
        organizationId: seededOrg.id,
        subject: { type: 'member', kiloUserId: memberUserId },
        fromDb: countingDb,
      });

      expect(statements).toHaveLength(1);
      expect(statements[0]?.toLowerCase()).toMatch(/^select\b/);
      expect(context.organization.id).toBe(seededOrg.id);
      expect(context.policyRevision).toBe(1);
      expect(context.defaultPolicies).toEqual([{ type: 'model_access', data: { mode: 'all' } }]);
      expect(context.groups).toEqual([
        { id: group.id, policies: [{ type: 'model_access', data: { mode: 'none' } }] },
      ]);
    });

    it('retains the caller transaction snapshot and ignores fromDb when tx is provided', async () => {
      const memberUserId = `policy-context-tx-${crypto.randomUUID()}`;
      const { organization: seededOrg } = await seedOrganizationFixture(memberUserId);

      await actualDrizzle.db.transaction(
        async tx => {
          const initial = await getOrganizationGroupPolicyContext({
            organizationId: seededOrg.id,
            subject: { type: 'member', kiloUserId: memberUserId },
            tx,
            fromDb: actualDrizzle.db,
          });
          expect(initial.policyRevision).toBe(1);

          await actualDrizzle.db
            .update(schema.organization_group_policy_settings)
            .set({ policy_revision: 2 })
            .where(eq(schema.organization_group_policy_settings.organization_id, seededOrg.id));

          const insideTx = await getOrganizationGroupPolicyContext({
            organizationId: seededOrg.id,
            subject: { type: 'member', kiloUserId: memberUserId },
            tx,
            fromDb: actualDrizzle.db,
          });
          expect(insideTx.policyRevision).toBe(1);
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );

      const outsideTx = await getOrganizationGroupPolicyContext({
        organizationId: seededOrg.id,
        subject: { type: 'member', kiloUserId: memberUserId },
        fromDb: actualDrizzle.db,
      });
      expect(outsideTx.policyRevision).toBe(2);
    });

    it('honors a replica-lag readDb.select hook when fromDb is passed while primary sees committed removal', async () => {
      const memberUserId = `policy-context-lag-${crypto.randomUUID()}`;
      const { organization: seededOrg } = await seedOrganizationFixture(memberUserId);

      await actualDrizzle.db.transaction(
        async laggingSnapshot => {
          const beforeRemoval = await getOrganizationGroupPolicyContext({
            organizationId: seededOrg.id,
            subject: { type: 'member', kiloUserId: memberUserId },
            tx: laggingSnapshot,
          });
          expect(beforeRemoval.policyRevision).toBe(1);

          await actualDrizzle.db
            .delete(schema.organization_memberships)
            .where(eq(schema.organization_memberships.organization_id, seededOrg.id));

          const laggingReadDb = new Proxy(actualDrizzle.readDb, {
            get(target, property) {
              if (property === 'select') return laggingSnapshot.select.bind(laggingSnapshot);
              return Reflect.get(target, property, target);
            },
          });

          const viaLaggingReplica = await getOrganizationGroupPolicyContext({
            organizationId: seededOrg.id,
            subject: { type: 'member', kiloUserId: memberUserId },
            fromDb: laggingReadDb,
          });
          expect(viaLaggingReplica.policyRevision).toBe(1);

          await expectTrpcError(
            getOrganizationGroupPolicyContext({
              organizationId: seededOrg.id,
              subject: { type: 'member', kiloUserId: memberUserId },
              fromDb: actualDrizzle.db,
            }),
            'UNAUTHORIZED',
            'You do not have direct access to this organization'
          );
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );
    });
  });
});

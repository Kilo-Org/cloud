import { db, readDb } from '@kilocode/web-shared/lib/drizzle';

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

function useTransactionRows(client: MockClient, rows: readonly Record<string, unknown>[]) {
  const tx = { select: jest.fn(), transaction: jest.fn() } as unknown as MockClient;
  const query = useRows(tx, rows);
  client.transaction.mockImplementation(
    async (callback: (txClient: unknown) => Promise<unknown>) => await callback(tx)
  );
  return { tx, query };
}

async function expectTrpcError(promise: Promise<unknown>, code: string, message: string) {
  await expect(promise).rejects.toMatchObject({ code, message });
}

describe('getOrganizationGroupPolicyContext', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads the whole context in one snapshot query in a primary repeatable-read transaction', async () => {
    const { tx, query } = useTransactionRows(primary, [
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

    expect(primary.transaction).toHaveBeenCalledTimes(1);
    expect(primary.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    });
    expect(tx.select).toHaveBeenCalledTimes(1);
    expect(primary.select).not.toHaveBeenCalled();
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

  it('uses fromDb when no transaction is provided', async () => {
    const { tx } = useTransactionRows(replica, [
      snapshot({ membershipUserId: null, groupId: null }),
    ]);

    await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'defaultAccess' },
      fromDb: replica as never,
    });

    expect(replica.transaction).toHaveBeenCalledTimes(1);
    expect(tx.select).toHaveBeenCalledTimes(1);
    expect(replica.select).not.toHaveBeenCalled();
    expect(primary.select).not.toHaveBeenCalled();
    expect(primary.transaction).not.toHaveBeenCalled();
  });

  it('returns canonical defaults and no groups without a settings row', async () => {
    useTransactionRows(primary, [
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
    useTransactionRows(primary, [
      snapshot({ membershipUserId: null, groupId: null, groupPolicies: null }),
    ]);

    const context = await getOrganizationGroupPolicyContext({
      organizationId,
      subject: { type: 'member', kiloUserId: userId, allowNonMember: true },
    });

    expect(context.groups).toEqual([]);
    expect(context.defaultPolicies).toEqual([{ type: 'model_access', data: { mode: 'all' } }]);
    expect(context.policyRevision).toBe(4);
  });

  it('rejects a non-member without allowNonMember', async () => {
    useTransactionRows(primary, [snapshot({ membershipUserId: null, groupId: null })]);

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
    useTransactionRows(primary, [snapshot({ organization: null, membershipUserId: null })]);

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
});

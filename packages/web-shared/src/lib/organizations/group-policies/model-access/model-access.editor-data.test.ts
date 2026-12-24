import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import type { getModelAccessPolicyEditorData as getModelAccessPolicyEditorDataFn } from './model-access.server';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const limit = jest.fn();
  const select = jest.fn();
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit,
  };
  select.mockReturnValue(chain);
  const db = { select };
  return { db, readDb: db, __mock: { select, limit } };
});

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => ({
    getModelsByProviderSnapshot: jest.fn(),
  })
);

type GetModelAccessPolicyEditorData = typeof getModelAccessPolicyEditorDataFn;

const { getModelsByProviderSnapshot: mockedGetModelsByProviderSnapshot } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server'
) as { getModelsByProviderSnapshot: jest.Mock<(...args: unknown[]) => Promise<unknown>> };

const drizzleMock = jest.requireMock('@kilocode/web-shared/lib/drizzle') as {
  __mock: {
    select: jest.Mock;
    limit: jest.Mock<(...args: unknown[]) => Promise<unknown>>;
  };
};
const mockDbSelect = drizzleMock.__mock.select;
const mockOrganizationRows = drizzleMock.__mock.limit;

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const SNAPSHOT = {
  providers: [{ slug: 'alpha', models: [] }],
  total_providers: 1,
  total_models: 0,
  generated_at: '2026-01-01T00:00:00.000Z',
};

let getModelAccessPolicyEditorData!: GetModelAccessPolicyEditorData;

beforeAll(async () => {
  ({ getModelAccessPolicyEditorData } = await import('./model-access.server'));
});

async function catchTrpcError(promise: Promise<unknown>): Promise<TRPCError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TRPCError) return error;
    throw error;
  }
  throw new Error('Expected the call to throw a TRPCError');
}

describe('getModelAccessPolicyEditorData', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('serves the catalog from the shared snapshot cache', async () => {
    mockOrganizationRows.mockResolvedValue([{ plan: 'enterprise' }]);
    mockedGetModelsByProviderSnapshot.mockResolvedValue(SNAPSHOT);

    const result = await getModelAccessPolicyEditorData(ORGANIZATION_ID);

    expect(result).toEqual({ policyType: 'model_access', catalog: SNAPSHOT });
    expect(mockedGetModelsByProviderSnapshot).toHaveBeenCalledTimes(1);
    // Only the organization entitlement lookup hits the primary database.
    expect(mockDbSelect).toHaveBeenCalledTimes(1);
  });

  it('fails with a precondition error when no snapshot has been synchronized', async () => {
    mockOrganizationRows.mockResolvedValue([{ plan: 'enterprise' }]);
    mockedGetModelsByProviderSnapshot.mockResolvedValue(null);

    const error = await catchTrpcError(getModelAccessPolicyEditorData(ORGANIZATION_ID));

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toBe('Model and provider catalog has not been synchronized.');
  });

  it('rejects an absent organization without reading the snapshot', async () => {
    mockOrganizationRows.mockResolvedValue([]);

    const error = await catchTrpcError(getModelAccessPolicyEditorData(ORGANIZATION_ID));

    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toBe('Organization not found');
    expect(mockedGetModelsByProviderSnapshot).not.toHaveBeenCalled();
  });

  it('rejects a non-Enterprise organization without reading the snapshot', async () => {
    mockOrganizationRows.mockResolvedValue([{ plan: 'teams' }]);

    const error = await catchTrpcError(getModelAccessPolicyEditorData(ORGANIZATION_ID));

    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toBe(ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE);
    expect(mockedGetModelsByProviderSnapshot).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import type { StoredModelsByProvider } from '@kilocode/db/schema-types';
import { TRPCError } from '@trpc/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { fetchLatestModelsByProviderSnapshotFromDb } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { getModelAccessPolicyEditorData } from './model-access.server';

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    ...jest.requireActual<object>(
      '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
    ),
    fetchLatestModelsByProviderSnapshotFromDb: jest.fn(),
  })
);

const mockedFetchLatestSnapshot = jest.mocked(fetchLatestModelsByProviderSnapshotFromDb);
const MISSING_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000000';

function snapshot(generatedAt: string): StoredModelsByProvider {
  return {
    providers: [
      {
        name: 'Alpha',
        displayName: 'Alpha',
        slug: `alpha-${generatedAt}`,
        dataPolicy: { training: true, retainsPrompts: false, canPublish: false },
        models: [
          {
            slug: 'alpha/model',
            name: 'Alpha Model',
            author: 'alpha',
            description: '',
            context_length: 1,
            input_modalities: [],
            output_modalities: [],
            group: '',
            updated_at: null,
            endpoint: null,
          },
        ],
      },
    ],
    total_providers: 1,
    total_models: 1,
    generated_at: generatedAt,
  };
}

async function catchTrpcError(promise: Promise<unknown>): Promise<TRPCError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TRPCError) return error;
    throw error;
  }
  throw new Error('Expected the call to throw a TRPCError');
}

describe('getModelAccessPolicyEditorData catalog snapshot cache', () => {
  const createdOrganizationIds: string[] = [];
  const baseTime = Date.now() + 1_000_000_000;
  let testIndex = 0;
  let now = baseTime;
  let restoreNow: (() => void) | undefined;

  beforeEach(() => {
    mockedFetchLatestSnapshot.mockReset();
    now = baseTime + testIndex * 10_000_000;
    testIndex += 1;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    restoreNow = () => nowSpy.mockRestore();
  });

  afterEach(async () => {
    restoreNow?.();
    restoreNow = undefined;
    for (const organizationId of createdOrganizationIds.toReversed()) {
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
    createdOrganizationIds.length = 0;
  });

  async function createOrganization(
    values: Partial<typeof organizations.$inferInsert> = {}
  ): Promise<string> {
    const [organization] = await db
      .insert(organizations)
      .values({ name: 'Model Access Organization', plan: 'enterprise', ...values })
      .returning();
    createdOrganizationIds.push(organization.id);
    return organization.id;
  }

  it('validates the organization before reading the catalog snapshot', async () => {
    const teamsOrganizationId = await createOrganization({ name: 'Teams', plan: 'teams' });
    const deletedOrganizationId = await createOrganization({
      name: 'Deleted',
      deleted_at: new Date().toISOString(),
    });

    const missingError = await catchTrpcError(
      getModelAccessPolicyEditorData(MISSING_ORGANIZATION_ID)
    );
    expect(missingError.code).toBe('NOT_FOUND');
    expect(missingError.message).toBe('Organization not found');

    const teamsError = await catchTrpcError(getModelAccessPolicyEditorData(teamsOrganizationId));
    expect(teamsError.code).toBe('FORBIDDEN');
    expect(teamsError.message).toBe(ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE);

    const deletedError = await catchTrpcError(
      getModelAccessPolicyEditorData(deletedOrganizationId)
    );
    expect(deletedError.code).toBe('NOT_FOUND');
    expect(deletedError.message).toBe('Organization not found');

    expect(mockedFetchLatestSnapshot).not.toHaveBeenCalled();
  });

  it('throws PRECONDITION_FAILED when the catalog snapshot is absent', async () => {
    const organizationId = await createOrganization();
    mockedFetchLatestSnapshot.mockResolvedValue(undefined);

    const error = await catchTrpcError(getModelAccessPolicyEditorData(organizationId));

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toBe('Model and provider catalog has not been synchronized.');
    expect(mockedFetchLatestSnapshot).toHaveBeenCalledTimes(1);
  });

  it('reuses the catalog snapshot across calls and refreshes it after the TTL', async () => {
    const organizationId = await createOrganization();
    const firstSnapshot = snapshot('2026-01-01T00:00:00.000Z');
    const refreshedSnapshot = snapshot('2026-01-01T00:10:01.000Z');
    mockedFetchLatestSnapshot
      .mockResolvedValueOnce(firstSnapshot)
      .mockResolvedValueOnce(refreshedSnapshot);

    const first = await getModelAccessPolicyEditorData(organizationId);
    const cached = await getModelAccessPolicyEditorData(organizationId);

    expect(first).toEqual({ policyType: 'model_access', catalog: firstSnapshot });
    expect(cached).toEqual({ policyType: 'model_access', catalog: firstSnapshot });
    expect(mockedFetchLatestSnapshot).toHaveBeenCalledTimes(1);

    now += MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS;
    const refreshed = await getModelAccessPolicyEditorData(organizationId);

    expect(refreshed).toEqual({ policyType: 'model_access', catalog: refreshedSnapshot });
    expect(mockedFetchLatestSnapshot).toHaveBeenCalledTimes(2);
  });
});

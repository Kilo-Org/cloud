import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { EnvironmentBuildStatus } from '@cloud-agent-shared/environment-build-status';
import type { User } from '@kilocode/db/schema';
import {
  createCallerFactory,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';

const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockEnvironmentBuildClientFor = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockStatus = jest.fn<(input: { environmentId: string }) => Promise<EnvironmentBuildStatus>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils');
  return {
    ...actual,
    ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
  };
});
jest.mock('@/lib/cloud-agent-next/environment-build-client', () => ({
  environmentBuildClientFor: (...args: unknown[]) => mockEnvironmentBuildClientFor(...args),
}));
jest.mock('@/lib/byoc/aws-connection', () => ({ awsNetworkSecretStore: jest.fn() }));

async function buildCallerFactory() {
  const { cloudEnvironmentsRouter } = await import('./cloud-environments-router');
  return createCallerFactory(createTRPCRouter({ cloudEnvironments: cloudEnvironmentsRouter }));
}

let createCaller: Awaited<ReturnType<typeof buildCallerFactory>>;

beforeAll(async () => {
  createCaller = await buildCallerFactory();
});

const USER = { id: 'synthetic-environment-owner' } as User;
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const ENVIRONMENT_A = '00000000-0000-4000-8000-000000000011';
const ENVIRONMENT_B = '00000000-0000-4000-8000-000000000012';

function statusFor(environmentId: string): EnvironmentBuildStatus {
  return {
    environmentId,
    supported: true,
    unsupportedReason: null,
    configurationRevision: 1,
    activeBuild: null,
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 1000,
  };
}

function caller(overrides: Partial<TRPCContext> = {}) {
  return createCaller({
    user: USER,
    headersList: new Headers({ authorization: 'Bearer synthetic-token' }),
    ...overrides,
  } as TRPCContext);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockEnsureOrganizationAccess.mockResolvedValue('member');
  mockStatus.mockImplementation(async input => statusFor(input.environmentId));
  mockEnvironmentBuildClientFor.mockResolvedValue({ status: mockStatus });
});

describe('cloudEnvironments.buildStatuses', () => {
  test('deduplicates environments and creates the build client once per batch', async () => {
    const result = await caller().cloudEnvironments.buildStatuses({
      organizationId: ORGANIZATION_ID,
      environmentIds: [ENVIRONMENT_A, ENVIRONMENT_B, ENVIRONMENT_A],
    });

    expect(mockEnvironmentBuildClientFor).toHaveBeenCalledTimes(1);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORGANIZATION_ID);
    expect(mockStatus).toHaveBeenCalledTimes(2);
    expect(mockStatus.mock.calls.map(call => call[0])).toEqual([
      { environmentId: ENVIRONMENT_A, kilocodeOrganizationId: ORGANIZATION_ID },
      { environmentId: ENVIRONMENT_B, kilocodeOrganizationId: ORGANIZATION_ID },
    ]);
    expect(result).toEqual({
      [ENVIRONMENT_A]: { ok: true, status: statusFor(ENVIRONMENT_A) },
      [ENVIRONMENT_B]: { ok: true, status: statusFor(ENVIRONMENT_B) },
    });
  });

  test('short-circuits an empty environment list without creating a build client', async () => {
    const result = await caller().cloudEnvironments.buildStatuses({
      organizationId: ORGANIZATION_ID,
      environmentIds: [],
    });

    expect(result).toEqual({});
    expect(mockEnvironmentBuildClientFor).not.toHaveBeenCalled();
    expect(mockStatus).not.toHaveBeenCalled();
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
  });

  test('isolates a per-environment status failure from healthy entries', async () => {
    mockStatus.mockImplementation(async input => {
      if (input.environmentId === ENVIRONMENT_B) {
        throw new Error('environment B unavailable');
      }
      return statusFor(input.environmentId);
    });

    const result = await caller().cloudEnvironments.buildStatuses({
      environmentIds: [ENVIRONMENT_A, ENVIRONMENT_B],
    });

    expect(result).toEqual({
      [ENVIRONMENT_A]: { ok: true, status: statusFor(ENVIRONMENT_A) },
      [ENVIRONMENT_B]: { ok: false },
    });
  });

  test('enforces the signed organization scope before reading any status', async () => {
    const signed = caller({ signedOrganizationId: ORGANIZATION_ID });

    await expect(
      signed.cloudEnvironments.buildStatuses({ environmentIds: [ENVIRONMENT_A] })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      signed.cloudEnvironments.buildStatuses({
        organizationId: OTHER_ORGANIZATION_ID,
        environmentIds: [ENVIRONMENT_A],
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnvironmentBuildClientFor).not.toHaveBeenCalled();
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();

    await expect(
      signed.cloudEnvironments.buildStatuses({
        organizationId: ORGANIZATION_ID,
        environmentIds: [ENVIRONMENT_A],
      })
    ).resolves.toMatchObject({ [ENVIRONMENT_A]: { ok: true } });
    expect(mockEnvironmentBuildClientFor).toHaveBeenCalledTimes(1);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
  });

  test('keeps buildStatus unchanged for existing callers', async () => {
    const result = await caller().cloudEnvironments.buildStatus({
      environmentId: ENVIRONMENT_A,
    });

    expect(result).toEqual(statusFor(ENVIRONMENT_A));
    expect(mockEnvironmentBuildClientFor).toHaveBeenCalledTimes(1);
    expect(mockStatus).toHaveBeenCalledTimes(1);
  });
});

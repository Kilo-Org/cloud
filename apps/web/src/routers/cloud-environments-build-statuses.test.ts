/* eslint-disable @typescript-eslint/no-require-imports -- Jest mocks must be registered before loading the router. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import {
  createCallerFactory,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import type * as CloudEnvironmentsRouter from './cloud-environments-router';

const mockStatus =
  jest.fn<
    (input: { environmentId: string; kilocodeOrganizationId?: string }) => Promise<unknown>
  >();
const mockClientFor = jest.fn<() => Promise<{ status: typeof mockStatus }>>();
const mockAssertSignedOrganizationScope = jest.fn<(...args: unknown[]) => unknown>();
const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@/lib/cloud-agent-next/environment-build-client', () => ({
  environmentBuildClientFor: (...args: unknown[]) =>
    (mockClientFor as (...params: unknown[]) => unknown)(...args),
}));

const mockBuildStatusBatchMax = 25;

jest.mock('@cloud-agent-shared/environment-build-status', () => ({
  ...jest.requireActual<Record<string, unknown>>('@cloud-agent-shared/environment-build-status'),
  ENVIRONMENT_BUILD_STATUS_BATCH_MAX: mockBuildStatusBatchMax,
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  assertSignedOrganizationScope: (...args: unknown[]) =>
    (mockAssertSignedOrganizationScope as (...params: unknown[]) => unknown)(...args),
  ensureOrganizationAccess: (...args: unknown[]) =>
    (mockEnsureOrganizationAccess as (...params: unknown[]) => unknown)(...args),
}));

const { cloudEnvironmentsRouter } =
  require('./cloud-environments-router') as typeof CloudEnvironmentsRouter;

const createCaller = createCallerFactory(
  createTRPCRouter({ cloudEnvironments: cloudEnvironmentsRouter })
);

const USER = { id: 'synthetic-build-status-user' } as User;
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

function environmentId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function statusFor(environmentIdValue: string) {
  return {
    environmentId: environmentIdValue,
    supported: true,
    unsupportedReason: null,
    configurationRevision: 1,
    activeBuild: null,
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 600_000,
  };
}

function caller() {
  return createCaller({
    user: USER,
    headersList: new Headers({ authorization: 'Bearer synthetic-token' }),
  } as TRPCContext).cloudEnvironments;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus.mockImplementation(async input => statusFor(input.environmentId));
  mockClientFor.mockResolvedValue({ status: mockStatus });
  mockAssertSignedOrganizationScope.mockReturnValue(undefined);
  mockEnsureOrganizationAccess.mockResolvedValue(undefined);
});

describe('cloudEnvironments.buildStatuses', () => {
  test('batches deduplicated environments through one client and one access check', async () => {
    const first = environmentId(1);
    const second = environmentId(2);

    const result = await caller().buildStatuses({
      organizationId: ORGANIZATION_ID,
      environmentIds: [first, second, first],
    });

    expect(mockAssertSignedOrganizationScope).toHaveBeenCalledTimes(1);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockClientFor).toHaveBeenCalledTimes(1);
    expect(mockStatus).toHaveBeenCalledTimes(2);
    expect(mockStatus.mock.calls.map(([input]) => input.environmentId).sort()).toEqual([
      first,
      second,
    ]);
    expect(mockStatus).toHaveBeenCalledWith({
      environmentId: expect.any(String),
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
    expect(result.statuses).toEqual({
      [first]: { ok: true, status: statusFor(first) },
      [second]: { ok: true, status: statusFor(second) },
    });
  });

  test('keeps an expected NOT_FOUND environment failure isolated from successful entries', async () => {
    const first = environmentId(1);
    const second = environmentId(2);
    mockStatus.mockImplementation(async input => {
      if (input.environmentId === second) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
      }
      return statusFor(input.environmentId);
    });

    const result = await caller().buildStatuses({ environmentIds: [first, second] });

    expect(result.statuses).toEqual({
      [first]: { ok: true, status: statusFor(first) },
      [second]: { ok: false },
    });
  });

  test('rethrows systemic failures instead of turning them into per-environment failures', async () => {
    const first = environmentId(1);
    const second = environmentId(2);
    mockStatus.mockImplementation(async input => {
      if (input.environmentId === second) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cloud Agent environment access denied',
        });
      }
      return statusFor(input.environmentId);
    });

    const batch = caller().buildStatuses({ environmentIds: [first, second] });
    await expect(batch).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('rethrows unclassified failures such as output-schema errors', async () => {
    mockStatus.mockRejectedValue(new Error('Invalid environment build status response'));

    const batch = caller().buildStatuses({ environmentIds: [environmentId(1)] });
    await expect(batch).rejects.toThrow('Invalid environment build status response');
  });

  test('enforces organization checks for empty input without invoking the build client', async () => {
    const result = await caller().buildStatuses({
      organizationId: ORGANIZATION_ID,
      environmentIds: [],
    });

    expect(mockAssertSignedOrganizationScope).toHaveBeenCalledTimes(1);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockClientFor).not.toHaveBeenCalled();
    expect(mockStatus).not.toHaveBeenCalled();
    expect(result).toEqual({ statuses: {} });
  });

  test('accepts the shared batch bound and rejects one more before reading statuses', async () => {
    const atBound = Array.from({ length: mockBuildStatusBatchMax }, (_, index) =>
      environmentId(index + 1)
    );
    await expect(caller().buildStatuses({ environmentIds: atBound })).resolves.toBeDefined();
    expect(mockClientFor).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();

    const overBound = Array.from({ length: mockBuildStatusBatchMax + 1 }, (_, index) =>
      environmentId(index + 1)
    );
    await expect(caller().buildStatuses({ environmentIds: overBound })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockClientFor).not.toHaveBeenCalled();
  });

  test('bounds worker fan-out concurrency', async () => {
    const environmentIds = Array.from({ length: 24 }, (_, index) => environmentId(index + 1));
    let active = 0;
    let maxActive = 0;
    const pending: Array<() => void> = [];
    mockStatus.mockImplementation(input => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise(resolve => {
        pending.push(() => {
          active -= 1;
          resolve(statusFor(input.environmentId));
        });
      });
    });

    const request = caller().buildStatuses({ environmentIds });
    let settled = 0;
    while (settled < environmentIds.length) {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(active).toBeLessThanOrEqual(8);
      const resolvers = pending.splice(0);
      for (const resolve of resolvers) {
        resolve();
      }
      settled += resolvers.length;
    }
    const result = await request;

    expect(maxActive).toBeLessThanOrEqual(8);
    expect(maxActive).toBeLessThan(environmentIds.length);
    expect(Object.keys(result.statuses)).toHaveLength(environmentIds.length);
  });
});

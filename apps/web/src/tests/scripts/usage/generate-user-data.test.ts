import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const USER_ID = '00000000-0000-4000-8000-000000000001';

const mockCliConfirm = jest.fn<(message: string) => Promise<boolean>>();
const mockDeletePersonalUsageFor = jest.fn<(userId: string) => Promise<{ deleted: number }>>();
const mockEnsureLookupsSeeded = jest.fn<() => Promise<unknown>>();
const mockGenerateAndInsertMockUsage =
  jest.fn<
    (
      scope: { kiloUserIds: string[]; organizationId: string | null },
      lookups: unknown
    ) => Promise<{ recordCount: number; totalCostMicrodollars: number }>
  >();
const mockFindFirst = jest.fn<() => Promise<unknown>>();

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: (message: string) => mockCliConfirm(message),
}));

jest.mock('@/scripts/usage/lib/generate-mock-usage', () => ({
  deletePersonalUsageFor: (userId: string) => mockDeletePersonalUsageFor(userId),
  ensureLookupsSeeded: () => mockEnsureLookupsSeeded(),
  generateAndInsertMockUsage: (
    scope: { kiloUserIds: string[]; organizationId: string | null },
    lookups: unknown
  ) => mockGenerateAndInsertMockUsage(scope, lookups),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      kilocode_users: {
        findFirst: () => mockFindFirst(),
      },
    },
  },
}));

jest.mock('@kilocode/db/schema', () => ({
  kilocode_users: {
    id: 'kilocode_users.id',
  },
}));

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(),
}));

async function loadScript() {
  return import('@/scripts/usage/generate-user-data');
}

type ConsoleSpy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let logSpy: ConsoleSpy;
let warnSpy: ConsoleSpy;

beforeEach(() => {
  jest.resetModules();
  mockCliConfirm.mockReset();
  mockDeletePersonalUsageFor.mockReset();
  mockEnsureLookupsSeeded.mockReset();
  mockGenerateAndInsertMockUsage.mockReset();
  mockFindFirst.mockReset().mockResolvedValue({
    google_user_name: 'Test User',
    google_user_email: 'test-user@example.com',
  });
  mockEnsureLookupsSeeded.mockResolvedValue({});
  mockGenerateAndInsertMockUsage.mockResolvedValue({
    recordCount: 3,
    totalCostMicrodollars: 100,
  });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
});

describe('generate-user-data reset confirmation', () => {
  test('returns early without deleting or generating usage when confirmation is declined', async () => {
    mockCliConfirm.mockResolvedValue(false);
    const { run } = await loadScript();

    await run(USER_ID, '--reset');

    expect(mockCliConfirm).toHaveBeenCalledTimes(1);
    expect(mockCliConfirm).toHaveBeenCalledWith(expect.stringContaining('--reset will DELETE'));
    expect(mockDeletePersonalUsageFor).not.toHaveBeenCalled();
    expect(mockEnsureLookupsSeeded).not.toHaveBeenCalled();
    expect(mockGenerateAndInsertMockUsage).not.toHaveBeenCalled();
  });

  test('deletes personal usage and generates personal-scope usage when confirmation is accepted', async () => {
    mockCliConfirm.mockResolvedValue(true);
    mockDeletePersonalUsageFor.mockResolvedValue({ deleted: 5 });
    const lookups = { models: [] };
    mockEnsureLookupsSeeded.mockResolvedValue(lookups);
    const { run } = await loadScript();

    await run(USER_ID, '--reset');

    expect(mockCliConfirm).toHaveBeenCalledTimes(1);
    expect(mockDeletePersonalUsageFor).toHaveBeenCalledTimes(1);
    expect(mockDeletePersonalUsageFor).toHaveBeenCalledWith(USER_ID);
    expect(mockEnsureLookupsSeeded).toHaveBeenCalledTimes(1);
    expect(mockGenerateAndInsertMockUsage).toHaveBeenCalledTimes(1);
    expect(mockGenerateAndInsertMockUsage).toHaveBeenCalledWith(
      { kiloUserIds: [USER_ID], organizationId: null },
      lookups
    );
  });
});

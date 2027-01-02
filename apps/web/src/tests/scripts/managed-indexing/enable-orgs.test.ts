import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const ADMIN_USER = {
  id: '00000000-0000-4000-8000-000000000099',
  google_user_email: 'admin@example.com',
  google_user_name: 'Admin User',
};

const TRIAL_ORG = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Trial Org',
  settings: {},
};

const OVERLAPPING_ORG = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Overlapping Org',
  settings: {},
};

const SEATS_ORG = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Seats Org',
  settings: {},
};

const mockCliConfirm = jest.fn<(message: string) => Promise<boolean>>();
const mockMutateOrganizationSettings =
  jest.fn<
    (
      orgId: string,
      updater: (org: { settings: Record<string, unknown> }) => unknown
    ) => Promise<void>
  >();
const mockCreateAuditLog = jest.fn<(entry: Record<string, unknown>) => Promise<void>>();
const mockSelect = jest.fn();

let trialOrgs: unknown[];
let seatsOrgs: unknown[];
let stdoutSpy: { mock: { calls: unknown[][] }; mockRestore: () => void };

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: (message: string) => mockCliConfirm(message),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => mockSelect(),
  },
}));

jest.mock('@kilocode/db/schema', () => ({
  organizations: {
    id: 'organizations.id',
    name: 'organizations.name',
    deleted_at: 'organizations.deleted_at',
    created_at: 'organizations.created_at',
    free_trial_end_at: 'organizations.free_trial_end_at',
    seat_count: 'organizations.seat_count',
    settings: 'organizations.settings',
  },
  kilocode_users: {
    id: 'kilocode_users.id',
    google_user_email: 'kilocode_users.google_user_email',
    google_user_name: 'kilocode_users.google_user_name',
  },
}));

jest.mock('drizzle-orm', () => ({
  isNull: jest.fn(),
  eq: jest.fn(),
  and: jest.fn(),
  or: jest.fn(),
  gt: jest.fn(),
  sql: jest.fn(),
}));

jest.mock('@kilocode/organization-entitlement', () => ({
  ORGANIZATION_TRIAL_DURATION_DAYS: 21,
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  mutateOrganizationSettings: (
    orgId: string,
    updater: (org: { settings: Record<string, unknown> }) => unknown
  ) => mockMutateOrganizationSettings(orgId, updater),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: (entry: Record<string, unknown>) => mockCreateAuditLog(entry),
}));

type ConsoleSpy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let logSpy: ConsoleSpy;
let errorSpy: ConsoleSpy;

beforeEach(() => {
  jest.resetModules();
  mockCliConfirm.mockReset();
  mockMutateOrganizationSettings.mockReset().mockResolvedValue(undefined);
  mockCreateAuditLog.mockReset().mockResolvedValue(undefined);
  mockSelect.mockReset();

  const { organizations, kilocode_users } = jest.requireMock<{
    organizations: unknown;
    kilocode_users: unknown;
  }>('@kilocode/db/schema');

  let orgQueryIndex = 0;
  mockSelect.mockImplementation(() => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === kilocode_users) {
          return { limit: () => Promise.resolve([ADMIN_USER]) };
        }
        if (table === organizations) {
          const rows = orgQueryIndex === 0 ? trialOrgs : seatsOrgs;
          orgQueryIndex++;
          return Promise.resolve(rows);
        }
        throw new Error('Unexpected table');
      },
    }),
  }));

  trialOrgs = [TRIAL_ORG, OVERLAPPING_ORG];
  seatsOrgs = [OVERLAPPING_ORG, SEATS_ORG];

  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  stdoutSpy = jest
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true) as unknown as typeof stdoutSpy;
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  stdoutSpy.mockRestore();
});

describe('enable-orgs script run', () => {
  test('returns without mutating settings or writing audits when confirmation is declined', async () => {
    mockCliConfirm.mockResolvedValue(false);
    const { run } = await import('@/scripts/managed-indexing/enable-orgs');

    const outcome = await run();

    expect(outcome).toBeUndefined();
    expect(mockCliConfirm).toHaveBeenCalledTimes(1);
    expect(mockCliConfirm).toHaveBeenCalledWith(
      'Do you want to enable code indexing for 2 organizations?'
    );
    expect(mockMutateOrganizationSettings).not.toHaveBeenCalled();
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(
      logSpy.mock.calls.some(args => String(args[0]).includes('Code indexing enablement complete'))
    ).toBe(false);
  });

  test('updates and audits each deduplicated organization when confirmation is accepted', async () => {
    mockCliConfirm.mockResolvedValue(true);
    const { run } = await import('@/scripts/managed-indexing/enable-orgs');

    const outcome = await run();

    expect(outcome).toBeUndefined();
    expect(mockCliConfirm).toHaveBeenCalledTimes(1);
    expect(mockCliConfirm).toHaveBeenCalledWith(
      'Do you want to enable code indexing for 2 organizations?'
    );
    expect(mockMutateOrganizationSettings).toHaveBeenCalledTimes(2);
    expect(mockMutateOrganizationSettings.mock.calls.map(args => args[0])).toEqual([
      TRIAL_ORG.id,
      SEATS_ORG.id,
    ]);
    const updater = mockMutateOrganizationSettings.mock.calls[0]?.[1];
    expect(updater?.({ settings: {} })).toEqual({ code_indexing_enabled: true });
    expect(mockCreateAuditLog).toHaveBeenCalledTimes(2);
    expect(mockCreateAuditLog.mock.calls.map(args => args[0].organization_id)).toEqual([
      TRIAL_ORG.id,
      SEATS_ORG.id,
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.some(args => String(args[0]).includes('2 in free trial'))).toBe(true);
    expect(logSpy.mock.calls.some(args => String(args[0]).includes('40 days old'))).toBe(false);
  });

  test('filters trial organizations with the canonical free trial window', async () => {
    mockCliConfirm.mockResolvedValue(false);
    const { sql } = jest.requireMock<{ sql: jest.Mock }>('drizzle-orm');
    const { organizations } = jest.requireMock<{
      organizations: { free_trial_end_at: string; created_at: string };
    }>('@kilocode/db/schema');
    const { run } = await import('@/scripts/managed-indexing/enable-orgs');

    await run();

    const trialPredicate = sql.mock.calls.find(
      (args: unknown[]) => Array.isArray(args[0]) && String(args[0][0]).includes('COALESCE(')
    ) as [string[], ...unknown[]] | undefined;
    expect(trialPredicate).toBeDefined();
    expect(trialPredicate?.[0].join('?')).toContain(
      "COALESCE(?, ? + ? * INTERVAL '1 day') >= NOW()"
    );
    expect(trialPredicate?.slice(1)).toEqual([
      organizations.free_trial_end_at,
      organizations.created_at,
      21,
    ]);
  });
});

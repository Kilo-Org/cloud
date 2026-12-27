import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const originalArgv = process.argv;

type SqlQuery = { strings: TemplateStringsArray };

const mockCliConfirm = jest.fn<(message: string) => Promise<boolean>>();
const mockCloseAllDrizzleConnections = jest.fn<() => Promise<void>>();
const mockDbExecute = jest.fn<(query: SqlQuery) => Promise<{ rows: unknown[] }>>();
const mockTxExecute =
  jest.fn<(query: SqlQuery) => Promise<{ rows: unknown[]; rowCount?: number }>>();
const mockTransaction =
  jest.fn<(callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>>();
const mockSql = jest.fn<(strings: TemplateStringsArray, ...values: unknown[]) => SqlQuery>(
  strings => ({ strings })
);

let closedPromise: Promise<void>;
let resolveClosed: () => void;
let previewCount: { rows: number; organizations: number };
let beforeCount: { rows: number; organizations: number };
let remainingCount: { rows: number; organizations: number };
let deletedRowCount: number;
let txSelectCount: number;

jest.mock('@/lib/load-env', () => ({}));

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: (message: string) => mockCliConfirm(message),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: (query: SqlQuery) => mockDbExecute(query),
    transaction: (callback: (tx: unknown) => Promise<unknown>) => mockTransaction(callback),
  },
  primaryDatabaseHost: () => 'db.example.test',
  closeAllDrizzleConnections: () => mockCloseAllDrizzleConnections(),
}));

jest.mock('@kilocode/db/schema', () => ({
  organization_membership_removals: 'organization_membership_removals',
  organization_memberships: 'organization_memberships',
}));

jest.mock('drizzle-orm', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => mockSql(strings, ...values),
}));

type ConsoleSpy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let logSpy: ConsoleSpy;
let errorSpy: ConsoleSpy;

function isDeleteQuery(query: SqlQuery): boolean {
  return query.strings.join('').includes('DELETE FROM');
}

beforeEach(() => {
  jest.resetModules();
  mockCliConfirm.mockReset();
  mockCloseAllDrizzleConnections.mockReset();
  closedPromise = new Promise(resolve => {
    resolveClosed = resolve;
  });
  mockCloseAllDrizzleConnections.mockImplementation(async () => {
    resolveClosed();
  });
  mockDbExecute.mockReset();
  mockTxExecute.mockReset();
  mockTransaction.mockReset();
  mockSql.mockClear();

  previewCount = { rows: 2, organizations: 1 };
  beforeCount = { rows: 2, organizations: 1 };
  remainingCount = { rows: 0, organizations: 0 };
  deletedRowCount = 2;
  txSelectCount = 0;

  mockDbExecute.mockImplementation(async () => ({ rows: [previewCount] }));
  mockTxExecute.mockImplementation(async query => {
    if (isDeleteQuery(query)) {
      return { rows: [], rowCount: deletedRowCount };
    }
    txSelectCount++;
    if (txSelectCount === 1) {
      return { rows: [beforeCount] };
    }
    return { rows: [remainingCount] };
  });
  mockTransaction.mockImplementation(async callback => {
    const tx = {
      execute: async (query: SqlQuery) => mockTxExecute(query),
    };
    return callback(tx);
  });

  process.argv = ['node', 'script', '--execute', '--removed-before=2020-01-01T00:00:00.000Z'];
  process.exitCode = undefined;

  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  process.argv = originalArgv;
  process.exitCode = undefined;
});

describe('cleanup-stale-membership-removals script entrypoint', () => {
  test('skips the delete transaction when confirmation is declined', async () => {
    mockCliConfirm.mockResolvedValue(false);

    await import('@/scripts/cleanup-stale-membership-removals');
    await closedPromise;

    expect(mockDbExecute).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith('Stale removal tombstones before: 2 (organizations: 1)');
    expect(mockCliConfirm).toHaveBeenCalledTimes(1);
    expect(mockCliConfirm).toHaveBeenCalledWith(
      'Delete 2 stale removal tombstones across 1 organizations?'
    );
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockTxExecute).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.some(args => String(args[0]).startsWith('Deleted:'))).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mockCloseAllDrizzleConnections).toHaveBeenCalledTimes(1);
  });

  test('runs the delete transaction and reports counts when confirmation is accepted', async () => {
    mockCliConfirm.mockResolvedValue(true);
    remainingCount = { rows: 0, organizations: 0 };

    await import('@/scripts/cleanup-stale-membership-removals');
    await closedPromise;

    expect(mockCliConfirm).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockTxExecute).toHaveBeenCalledTimes(3);
    expect(logSpy).toHaveBeenCalledWith('Deleted: 2');
    expect(logSpy).toHaveBeenCalledWith('Stale removal tombstones remaining before cutoff: 0');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mockCloseAllDrizzleConnections).toHaveBeenCalledTimes(1);
  });
});

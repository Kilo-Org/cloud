import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

type CountResult = { rows: Array<{ rows: number; organizations: number }> };
type TransactionCallback = (tx: {
  execute: (query: unknown) => Promise<unknown>;
}) => Promise<unknown>;

const dbExecuteMock = jest.fn<(query: unknown) => Promise<CountResult>>();
const dbTransactionMock = jest.fn<(callback: TransactionCallback) => Promise<unknown>>();
const txExecuteMock = jest.fn<(query: unknown) => Promise<unknown>>();
const cliConfirmMock = jest.fn<(message: string) => Promise<boolean>>();
const closeAllDrizzleConnectionsMock = jest.fn<() => Promise<void>>();

jest.mock('../lib/load-env', () => ({}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: (query: unknown) => dbExecuteMock(query),
    transaction: (callback: TransactionCallback) => dbTransactionMock(callback),
  },
  primaryDatabaseHost: () => 'localhost',
  closeAllDrizzleConnections: () => closeAllDrizzleConnectionsMock(),
}));

jest.mock('@kilocode/db/schema', () => ({
  organization_membership_removals: {},
  organization_memberships: {},
}));

jest.mock('drizzle-orm', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
}));

jest.mock('./lib/cli-confirm', () => ({
  cliConfirm: (message: string) => cliConfirmMock(message),
}));

async function loadScript() {
  await import('./cleanup-stale-membership-removals');
}

function createConnectionsClosedSignal() {
  let resolveClosed: (() => void) | undefined;
  const closed = new Promise<void>(resolve => {
    resolveClosed = resolve;
  });
  closeAllDrizzleConnectionsMock.mockImplementation(async () => {
    resolveClosed?.();
  });
  return closed;
}

describe('cleanup-stale-membership-removals script entrypoint', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    jest.resetModules();
    dbExecuteMock.mockReset();
    dbTransactionMock.mockReset();
    txExecuteMock.mockReset();
    cliConfirmMock.mockReset();
    closeAllDrizzleConnectionsMock.mockReset().mockResolvedValue(undefined);
    process.argv = [
      originalArgv[0],
      originalArgv[1],
      '--execute',
      '--removed-before=2020-01-01T00:00:00Z',
    ];
    process.exitCode = undefined;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.argv = originalArgv;
  });

  test('aborts before the delete transaction when confirmation is declined', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    dbExecuteMock.mockResolvedValue({ rows: [{ rows: 3, organizations: 2 }] });
    cliConfirmMock.mockResolvedValue(false);
    const closed = createConnectionsClosedSignal();

    await loadScript();
    await closed;
    expect(cliConfirmMock).toHaveBeenCalledTimes(1);
    expect(cliConfirmMock).toHaveBeenCalledWith(
      'Delete 3 stale removal tombstones across 2 organizations?'
    );
    expect(dbTransactionMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Stale removal tombstones before: 3 (organizations: 2)');
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  test('runs the delete transaction and closes connections when confirmation is accepted', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    dbExecuteMock.mockResolvedValue({ rows: [{ rows: 3, organizations: 2 }] });
    cliConfirmMock.mockResolvedValue(true);
    txExecuteMock
      .mockResolvedValueOnce({ rows: [{ rows: 3, organizations: 2 }] })
      .mockResolvedValueOnce({ rowCount: 3 })
      .mockResolvedValueOnce({ rows: [{ rows: 0, organizations: 0 }] });
    dbTransactionMock.mockImplementation(async callback => {
      return callback({ execute: query => txExecuteMock(query) });
    });
    const closed = createConnectionsClosedSignal();

    await loadScript();
    await closed;
    expect(cliConfirmMock).toHaveBeenCalledTimes(1);
    expect(dbTransactionMock).toHaveBeenCalledTimes(1);
    expect(txExecuteMock).toHaveBeenCalledTimes(3);
    expect(logSpy).toHaveBeenCalledWith('Deleted: 3');
    expect(logSpy).toHaveBeenCalledWith('Stale removal tombstones remaining before cutoff: 0');
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });
});

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const DIRECTORY_ID = 'directory_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const WORKOS_ORGANIZATION_ID = 'org_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const originalArgv = process.argv;

const mockCliConfirm = jest.fn<(message: string) => Promise<boolean>>();
const mockCloseAllDrizzleConnections = jest.fn<() => Promise<void>>();
const mockTransaction =
  jest.fn<(callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>>();
const mockLockOrganizationHierarchyMutations =
  jest.fn<(tx: unknown, ids: string[]) => Promise<void>>();
const mockSelect = jest.fn();
const mockUpdate = jest.fn();
const mockSet = jest.fn();
const mockWhere = jest.fn<(...args: unknown[]) => Promise<{ rowCount: number }>>();

let selectCallCount = 0;
let targetRow: Record<string, unknown>;
let otherCount: number;
let mockTx: { select: typeof mockSelect; update: typeof mockUpdate };
let closedPromise: Promise<void>;
let resolveClosed: () => void;

jest.mock('@/lib/load-env', () => ({}));

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: (message: string) => mockCliConfirm(message),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => mockSelect(),
    transaction: (callback: (tx: unknown) => Promise<unknown>) => mockTransaction(callback),
  },
  primaryDatabaseHost: () => 'db.example.test',
  closeAllDrizzleConnections: () => mockCloseAllDrizzleConnections(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/sso-domain-authority-lock', () => ({
  lockOrganizationHierarchyMutations: (tx: unknown, ids: string[]) =>
    mockLockOrganizationHierarchyMutations(tx, ids),
}));

jest.mock('@kilocode/db/schema', () => ({
  organizations: {
    id: 'organizations.id',
    directory_id: 'organizations.directory_id',
    directory_adopted_at: 'organizations.directory_adopted_at',
    external_org_id: 'organizations.external_org_id',
    parent_organization_id: 'organizations.parent_organization_id',
    deleted_at: 'organizations.deleted_at',
  },
}));

jest.mock('drizzle-orm', () => ({
  and: jest.fn(),
  eq: jest.fn(),
  isNull: jest.fn(),
  ne: jest.fn(),
  sql: jest.fn(),
}));

async function loadScript() {
  await import('@/scripts/d2026-12-17_bind-directory-root-organization');
}

type ConsoleSpy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let logSpy: ConsoleSpy;
let errorSpy: ConsoleSpy;

beforeEach(() => {
  jest.resetModules();
  mockCliConfirm.mockReset();
  closedPromise = new Promise(resolve => {
    resolveClosed = resolve;
  });
  mockCloseAllDrizzleConnections.mockReset().mockImplementation(async () => {
    resolveClosed();
  });
  mockTransaction.mockReset();
  mockLockOrganizationHierarchyMutations.mockReset().mockResolvedValue(undefined);
  mockSelect.mockReset();
  mockUpdate.mockReset();
  mockSet.mockReset();
  mockWhere.mockReset().mockResolvedValue({ rowCount: 1 });

  selectCallCount = 0;
  targetRow = {
    directoryId: null,
    externalOrgId: WORKOS_ORGANIZATION_ID,
    parentOrganizationId: null,
    deletedAt: null,
  };
  otherCount = 0;

  mockSelect.mockImplementation(() => {
    const rows = selectCallCount++ % 2 === 0 ? [targetRow] : [{ count: otherCount }];
    return { from: () => ({ where: () => Promise.resolve(rows) }) };
  });
  mockSet.mockImplementation(() => ({ where: mockWhere }));
  mockUpdate.mockImplementation(() => ({ set: mockSet }));
  mockTx = { select: mockSelect, update: mockUpdate };
  mockTransaction.mockImplementation(callback => callback(mockTx));

  process.argv = [
    'node',
    'script',
    '--execute',
    `--organization-id=${ORGANIZATION_ID}`,
    `--directory-id=${DIRECTORY_ID}`,
    `--workos-organization-id=${WORKOS_ORGANIZATION_ID}`,
  ];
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

describe('bind directory root organization script entrypoint', () => {
  test('aborts without locking or updating when confirmation is declined', async () => {
    mockCliConfirm.mockResolvedValue(false);

    await loadScript();
    await closedPromise;

    expect(mockCliConfirm).toHaveBeenCalledWith(
      'Bind the directory to the target root organization?'
    );
    expect(logSpy).toHaveBeenCalledWith('Target root eligible: yes');
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockLockOrganizationHierarchyMutations).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.some(args => String(args[0]).startsWith('Updated:'))).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mockCloseAllDrizzleConnections).toHaveBeenCalledTimes(1);
  });

  test('binds the directory and records adoption when confirmation is accepted', async () => {
    mockCliConfirm.mockResolvedValue(true);

    await loadScript();
    await closedPromise;

    expect(mockCliConfirm).toHaveBeenCalledWith(
      'Bind the directory to the target root organization?'
    );
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockLockOrganizationHierarchyMutations).toHaveBeenCalledWith(mockTx, [ORGANIZATION_ID]);
    expect(mockSet).toHaveBeenCalledWith({
      directory_id: DIRECTORY_ID,
      directory_adopted_at: expect.any(String),
    });
    expect(mockWhere).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith('Updated: 1');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mockCloseAllDrizzleConnections).toHaveBeenCalledTimes(1);
  });
});

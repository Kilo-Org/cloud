jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(),
  },
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { run } from '@/scripts/audit-logs/simulate-auto-model-change';
import { exitCodeForOutcome } from '@/scripts/lib/script-outcome';

const selectMock = db.select as jest.Mock;

function mockOrganizationLookup(rows: unknown[]) {
  const where = jest.fn().mockResolvedValue(rows);
  const from = jest.fn().mockReturnValue({ where });
  selectMock.mockReturnValue({ from });
  return { selectMock, from, where };
}

let consoleErrorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
});

test('missing orgId fails with exit code 1 without touching the database', async () => {
  const outcome = await run();

  expect(outcome).toEqual({ exitCode: 1 });
  expect(exitCodeForOutcome(outcome)).toBe(1);
  expect(selectMock).not.toHaveBeenCalled();
  expect(createAuditLog).not.toHaveBeenCalled();
  expect(consoleErrorSpy).toHaveBeenCalledWith(
    'Usage: pnpm script:run audit-logs simulate-auto-model-change <org_id> [added|removed|mixed]'
  );
});

test('missing organization fails with exit code 1 without side effects', async () => {
  const { selectMock: select, from, where } = mockOrganizationLookup([]);

  const outcome = await run('00000000-0000-4000-8000-000000000001');

  expect(outcome).toEqual({ exitCode: 1 });
  expect(exitCodeForOutcome(outcome)).toBe(1);
  expect(select).toHaveBeenCalledTimes(1);
  expect(from).toHaveBeenCalledTimes(1);
  expect(where).toHaveBeenCalledTimes(1);
  expect(createAuditLog).not.toHaveBeenCalled();
  expect(consoleErrorSpy).toHaveBeenCalledWith(
    'Organization 00000000-0000-4000-8000-000000000001 not found.'
  );
});

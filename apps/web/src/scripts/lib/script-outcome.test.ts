jest.mock('@/scripts/lib/local-database', () => ({
  localDb: {
    delete: jest.fn(),
    select: jest.fn(),
    transaction: jest.fn(),
    query: {
      organizations: {
        findFirst: jest.fn(),
      },
    },
  },
  localPool: {
    end: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: jest.fn(),
}));

import { localDb, localPool } from '@/scripts/lib/local-database';
import { cliConfirm } from '@/scripts/lib/cli-confirm';
import { run as runCreateTrialTestOrgs } from '@/scripts/db/create-trial-test-orgs';
import { run as runSeedFakeUsage } from '@/scripts/db/seed-fake-usage-for-org';
import { exitCodeForOutcome } from '@/scripts/lib/script-outcome';

beforeEach(() => {
  jest.clearAllMocks();
});

test('create-trial-test-orgs closes the local pool when a database call fails', async () => {
  (localDb.delete as jest.Mock).mockReturnValue({
    where: jest.fn().mockRejectedValue(new Error('database unavailable')),
  });

  await expect(runCreateTrialTestOrgs()).rejects.toThrow('database unavailable');
  expect(localPool.end).toHaveBeenCalledTimes(1);
});

test('seed-fake-usage-for-org closes the local pool when validation fails', async () => {
  await expect(runSeedFakeUsage()).rejects.toThrow('Organization ID is required');
  expect(localPool.end).toHaveBeenCalledTimes(1);
});

test('seed-fake-usage-for-org declines confirmation without writing and closes the local pool', async () => {
  (localDb.query.organizations.findFirst as jest.Mock).mockResolvedValueOnce({
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Acme Org',
  });
  (cliConfirm as jest.Mock).mockResolvedValueOnce(false);

  await expect(runSeedFakeUsage('00000000-0000-4000-8000-000000000001')).resolves.toBeUndefined();

  expect(cliConfirm).toHaveBeenCalledTimes(1);
  expect(cliConfirm).toHaveBeenCalledWith(expect.stringContaining('Acme Org'));
  expect(localDb.select).not.toHaveBeenCalled();
  expect(localDb.transaction).not.toHaveBeenCalled();
  expect(localPool.end).toHaveBeenCalledTimes(1);
});

test('resolving nothing exits 0', () => {
  expect(exitCodeForOutcome(undefined)).toBe(0);
});

test.each([0, 1, 3, 255])('an exitCode of %p is used as is', exitCode => {
  expect(exitCodeForOutcome({ exitCode })).toBe(exitCode);
});

test.each([
  ['NaN', { exitCode: NaN }, 'NaN'],
  ['a fraction', { exitCode: 1.5 }, '1.5'],
  ['a negative code', { exitCode: -1 }, '-1'],
  ['a code above 255', { exitCode: 256 }, '256'],
  ['Infinity', { exitCode: Infinity }, 'Infinity'],
  ['a numeric string', { exitCode: '3' }, '3'],
  ['a non-object', 7, 'undefined'],
  ['null', null, 'undefined'],
  ['a missing field', {}, 'undefined'],
  ['an inherited field', Object.create({ exitCode: 3 }), 'undefined'],
])('%s is rejected', (_name, outcome, shown) => {
  expect(() => exitCodeForOutcome(outcome)).toThrow(`run() resolved invalid exitCode ${shown}`);
});

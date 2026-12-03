import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { attachDatabasePool } from '@vercel/functions';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { factoryBlobStore } from './blob';
import { openFactoryDatabase } from './database';
import { hasFactoryGrant } from './grants';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@vercel/functions', () => ({ attachDatabasePool: jest.fn() }));
jest.mock('./blob', () => ({ factoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({ openFactoryDatabase: jest.fn() }));
jest.mock('./grants', () => ({ hasFactoryGrant: jest.fn() }));

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, 'env', { ...process.env, VERCEL: '1' });
  delete process.env.FACTORY_ENABLED;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

afterEach(() => jest.restoreAllMocks());

function enableFactoryInProduction() {
  process.env.FACTORY_ENABLED = 'true';
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
}

function mockFactoryDatabase() {
  const pool = new pg.Pool();
  const end = jest.spyOn(pool, 'end');
  const db = drizzle(pool);
  jest.mocked(openFactoryDatabase).mockReturnValueOnce({ db, pool });
  return { db, pool, end };
}

it.each([
  ['production', 'production', undefined],
  ['preview', 'staging', 'true'],
  ['preview', 'preview', 'true'],
  ['production', undefined, 'true'],
])('does not initialize storage in %s/%s with switch %s', async (env, target, enabled) => {
  process.env.VERCEL_ENV = env;
  if (target) process.env.VERCEL_TARGET_ENV = target;
  if (enabled) process.env.FACTORY_ENABLED = enabled;
  const { getFactoryAccess } = await import('./runtime');
  await expect(getFactoryAccess('tester')).resolves.toBe('denied');
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(openFactoryDatabase).not.toHaveBeenCalled();
  expect(factoryBlobStore).not.toHaveBeenCalled();
  expect(attachDatabasePool).not.toHaveBeenCalled();
});

it('reports an unavailable Factory database without trying Cloud DB or Blob', async () => {
  enableFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockRejectedValueOnce(new Error('secret is unavailable'));
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(readServerSecret).toHaveBeenCalledTimes(1);
  expect(readServerSecret).toHaveBeenCalledWith('FACTORY_DATABASE_URL');
  expect(hasFactoryGrant).not.toHaveBeenCalled();
  expect(factoryBlobStore).not.toHaveBeenCalled();
});

it('recovers on the same instance after a rejected database credential is corrected', async () => {
  enableFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const rejected = mockFactoryDatabase();
  const corrected = mockFactoryDatabase();
  jest
    .mocked(readServerSecret)
    .mockResolvedValueOnce('rejected-credential')
    .mockResolvedValue('corrected-credential');
  jest
    .mocked(hasFactoryGrant)
    .mockRejectedValueOnce(Object.assign(new Error('invalid password'), { code: '28P01' }))
    .mockResolvedValue(true);
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(factoryBlobStore).not.toHaveBeenCalled();
  await expect(getFactoryAccess('tester')).resolves.toBe('allowed');
  await expect(getFactoryAccess('tester')).resolves.toBe('allowed');

  expect(openFactoryDatabase).toHaveBeenCalledTimes(2);
  expect(openFactoryDatabase).toHaveBeenNthCalledWith(2, 'corrected-credential');
  expect(jest.mocked(hasFactoryGrant).mock.calls.map(([db]) => db === corrected.db)).toEqual([
    false,
    true,
    true,
  ]);
  expect(attachDatabasePool).toHaveBeenCalledWith(corrected.pool);
  expect(rejected.end).toHaveBeenCalledTimes(1);
  expect(corrected.end).not.toHaveBeenCalled();
});

it('lets in-flight database operations finish on the retired pool during rotation', async () => {
  enableFactoryInProduction();
  const original = mockFactoryDatabase();
  const replacement = mockFactoryDatabase();
  const grantStarted = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<boolean>();
  jest.mocked(readServerSecret).mockResolvedValue('original-credential');
  jest
    .mocked(hasFactoryGrant)
    .mockImplementationOnce(() => {
      grantStarted.resolve();
      return grant.promise;
    })
    .mockResolvedValue(true);
  const { getFactoryAccess } = await import('./runtime');

  const inFlight = getFactoryAccess('first-tester');
  await grantStarted.promise;
  try {
    jest.mocked(readServerSecret).mockResolvedValue('replacement-credential');
    await expect(getFactoryAccess('second-tester')).resolves.toBe('allowed');
    expect(jest.mocked(hasFactoryGrant).mock.lastCall?.[0]).toBe(replacement.db);
    expect(original.end).not.toHaveBeenCalled();
  } finally {
    grant.resolve(true);
    await inFlight;
  }

  await expect(inFlight).resolves.toBe('allowed');
  expect(original.end).toHaveBeenCalledTimes(1);
  expect(replacement.end).not.toHaveBeenCalled();
});

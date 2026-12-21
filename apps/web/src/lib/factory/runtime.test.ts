import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { attachDatabasePool } from '@vercel/functions';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { canCurrentUserAccessFactory } from '@/lib/admin/admin-permissions';
import { factoryBlobStore } from './blob';
import { openFactoryDatabase } from './database';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@vercel/functions', () => ({ attachDatabasePool: jest.fn() }));
jest.mock('./blob', () => ({ factoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({ openFactoryDatabase: jest.fn() }));
jest.mock('@/lib/admin/admin-permissions', () => ({ canCurrentUserAccessFactory: jest.fn() }));

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(canCurrentUserAccessFactory).mockResolvedValue(true);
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
  const query = jest.fn().mockResolvedValue({ rows: [] });
  pool.query = query;
  const db = drizzle(pool);
  jest.mocked(openFactoryDatabase).mockReturnValueOnce({ db, pool });
  return { query, pool, end };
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
  expect(canCurrentUserAccessFactory).not.toHaveBeenCalled();
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(openFactoryDatabase).not.toHaveBeenCalled();
  expect(factoryBlobStore).not.toHaveBeenCalled();
  expect(attachDatabasePool).not.toHaveBeenCalled();
});

it('never touches Factory secrets or storage without verified Cloud permission', async () => {
  enableFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest
    .mocked(canCurrentUserAccessFactory)
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error('primary unavailable'));
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('denied');
  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(canCurrentUserAccessFactory).toHaveBeenCalledWith('tester');
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(openFactoryDatabase).not.toHaveBeenCalled();
  expect(factoryBlobStore).not.toHaveBeenCalled();
});

it('reports an unavailable Factory database without falling back to Cloud storage or Blob', async () => {
  enableFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockRejectedValueOnce(new Error('secret is unavailable'));
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(readServerSecret).toHaveBeenCalledTimes(1);
  expect(readServerSecret).toHaveBeenCalledWith('FACTORY_DATABASE_URL');
  expect(openFactoryDatabase).not.toHaveBeenCalled();
  expect(factoryBlobStore).not.toHaveBeenCalled();
});

it('requires private Blob configuration even with working databases', async () => {
  enableFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockResolvedValue('working-credential');
  const storage = mockFactoryDatabase();
  jest.mocked(factoryBlobStore).mockRejectedValueOnce(new Error('missing OIDC'));
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(storage.query).toHaveBeenCalledTimes(1);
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
  rejected.query.mockRejectedValueOnce(
    Object.assign(new Error('invalid password'), { code: '28P01' })
  );
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(factoryBlobStore).not.toHaveBeenCalled();
  await expect(getFactoryAccess('tester')).resolves.toBe('allowed');
  await expect(getFactoryAccess('tester')).resolves.toBe('allowed');

  expect(openFactoryDatabase).toHaveBeenCalledTimes(2);
  expect(openFactoryDatabase).toHaveBeenNthCalledWith(2, 'corrected-credential');
  expect(rejected.query).toHaveBeenCalledTimes(1);
  expect(corrected.query).toHaveBeenCalledTimes(2);
  expect(attachDatabasePool).toHaveBeenCalledWith(corrected.pool);
  expect(rejected.end).toHaveBeenCalledTimes(1);
  expect(corrected.end).not.toHaveBeenCalled();
});

it('lets in-flight database operations finish on the retired pool during rotation', async () => {
  enableFactoryInProduction();
  const original = mockFactoryDatabase();
  const replacement = mockFactoryDatabase();
  const probeStarted = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<{ rows: never[] }>();
  jest.mocked(readServerSecret).mockResolvedValue('original-credential');
  original.query.mockImplementationOnce(() => {
    probeStarted.resolve();
    return probe.promise;
  });
  const { getFactoryAccess } = await import('./runtime');

  const inFlight = getFactoryAccess('first-tester');
  await probeStarted.promise;
  try {
    jest.mocked(readServerSecret).mockResolvedValue('replacement-credential');
    await expect(getFactoryAccess('second-tester')).resolves.toBe('allowed');
    expect(replacement.query).toHaveBeenCalledTimes(1);
    expect(original.end).not.toHaveBeenCalled();
  } finally {
    probe.resolve({ rows: [] });
    await inFlight;
  }

  await expect(inFlight).resolves.toBe('allowed');
  expect(original.end).toHaveBeenCalledTimes(1);
  expect(replacement.end).not.toHaveBeenCalled();
});

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { attachDatabasePool } from '@vercel/functions';
import { factoryBlobStore } from './blob';
import { openFactoryDatabase } from './database';
import { hasFactoryGrant } from './grants';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@vercel/functions', () => ({ attachDatabasePool: jest.fn() }));
jest.mock('./blob', () => ({ factoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({ openFactoryDatabase: jest.fn() }));
jest.mock('./grants', () => ({ hasFactoryGrant: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', { ...process.env, VERCEL: '1' });
  delete process.env.FACTORY_ENABLED;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

afterEach(() => jest.restoreAllMocks());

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
  process.env.FACTORY_ENABLED = 'true';
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockRejectedValueOnce(new Error('secret is unavailable'));
  const { getFactoryAccess } = await import('./runtime');

  await expect(getFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(readServerSecret).toHaveBeenCalledTimes(1);
  expect(readServerSecret).toHaveBeenCalledWith('FACTORY_DATABASE_URL');
  expect(hasFactoryGrant).not.toHaveBeenCalled();
  expect(factoryBlobStore).not.toHaveBeenCalled();
});

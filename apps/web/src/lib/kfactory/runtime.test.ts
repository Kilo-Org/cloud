import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { attachDatabasePool } from '@vercel/functions';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { canCurrentUserAccessKFactory } from '@/lib/admin/admin-permissions';
import { kfactoryBlobStore } from './blob';
import { openKFactoryDatabase } from './database';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
  serverSecretFromSts: jest.fn(),
}));
jest.mock('@vercel/functions', () => ({ attachDatabasePool: jest.fn() }));
jest.mock('./blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({ openKFactoryDatabase: jest.fn() }));
jest.mock('@/lib/admin/admin-permissions', () => ({ canCurrentUserAccessKFactory: jest.fn() }));

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(canCurrentUserAccessKFactory).mockResolvedValue(true);
  jest.replaceProperty(process, 'env', { ...process.env, VERCEL: '1' });
  delete process.env.FACTORY_ENABLED;
  delete process.env.FACTORY_ERASURE_DATABASE_URL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  jest.mocked(serverSecretFromSts).mockReset().mockReturnValue(false);
});

afterEach(() => jest.restoreAllMocks());

function enableKFactoryInProduction() {
  process.env.FACTORY_ENABLED = 'true';
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
}

function mockKFactoryDatabase() {
  const pool = new pg.Pool();
  const end = jest.spyOn(pool, 'end');
  const query = jest.fn().mockResolvedValue({ rows: [] });
  pool.query = query;
  const db = drizzle(pool);
  jest.mocked(openKFactoryDatabase).mockReturnValueOnce({ db, pool });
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
  const { getKFactoryAccess } = await import('./runtime');
  await expect(getKFactoryAccess('tester')).resolves.toBe('denied');
  expect(canCurrentUserAccessKFactory).not.toHaveBeenCalled();
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(openKFactoryDatabase).not.toHaveBeenCalled();
  expect(kfactoryBlobStore).not.toHaveBeenCalled();
  expect(attachDatabasePool).not.toHaveBeenCalled();
});

it('never touches KFactory secrets or storage without verified Cloud permission', async () => {
  enableKFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest
    .mocked(canCurrentUserAccessKFactory)
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error('primary unavailable'));
  const { getKFactoryAccess } = await import('./runtime');

  await expect(getKFactoryAccess('tester')).resolves.toBe('denied');
  await expect(getKFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(canCurrentUserAccessKFactory).toHaveBeenCalledWith('tester');
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(openKFactoryDatabase).not.toHaveBeenCalled();
  expect(kfactoryBlobStore).not.toHaveBeenCalled();
});

it('reports an unavailable KFactory database without falling back to Cloud storage or Blob', async () => {
  enableKFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockRejectedValueOnce(new Error('secret is unavailable'));
  const { getKFactoryAccess } = await import('./runtime');

  await expect(getKFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(readServerSecret).toHaveBeenCalledTimes(1);
  expect(readServerSecret).toHaveBeenCalledWith('FACTORY_DATABASE_URL');
  expect(openKFactoryDatabase).not.toHaveBeenCalled();
  expect(kfactoryBlobStore).not.toHaveBeenCalled();
});

it('requires private Blob configuration even with working databases', async () => {
  enableKFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockResolvedValue('working-credential');
  const storage = mockKFactoryDatabase();
  jest.mocked(kfactoryBlobStore).mockRejectedValueOnce(new Error('missing OIDC'));
  const { getKFactoryAccess } = await import('./runtime');

  await expect(getKFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(storage.query).toHaveBeenCalledTimes(1);
});

it('recovers on the same instance after a rejected database credential is corrected', async () => {
  enableKFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const rejected = mockKFactoryDatabase();
  const corrected = mockKFactoryDatabase();
  jest
    .mocked(readServerSecret)
    .mockResolvedValueOnce('rejected-credential')
    .mockResolvedValue('corrected-credential');
  rejected.query.mockRejectedValueOnce(
    Object.assign(new Error('invalid password'), { code: '28P01' })
  );
  const { getKFactoryAccess } = await import('./runtime');

  await expect(getKFactoryAccess('tester')).resolves.toBe('unavailable');
  expect(kfactoryBlobStore).not.toHaveBeenCalled();
  await expect(getKFactoryAccess('tester')).resolves.toBe('allowed');
  await expect(getKFactoryAccess('tester')).resolves.toBe('allowed');

  expect(openKFactoryDatabase).toHaveBeenCalledTimes(2);
  expect(openKFactoryDatabase).toHaveBeenNthCalledWith(2, 'corrected-credential');
  expect(rejected.query).toHaveBeenCalledTimes(1);
  expect(corrected.query).toHaveBeenCalledTimes(2);
  expect(attachDatabasePool).toHaveBeenCalledWith(corrected.pool);
  expect(rejected.end).toHaveBeenCalledTimes(1);
  expect(corrected.end).not.toHaveBeenCalled();
});

it('lets in-flight database operations finish on the retired pool during rotation', async () => {
  enableKFactoryInProduction();
  const original = mockKFactoryDatabase();
  const replacement = mockKFactoryDatabase();
  const probeStarted = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<{ rows: never[] }>();
  jest.mocked(readServerSecret).mockResolvedValue('original-credential');
  original.query.mockImplementationOnce(() => {
    probeStarted.resolve();
    return probe.promise;
  });
  const { getKFactoryAccess } = await import('./runtime');

  const inFlight = getKFactoryAccess('first-tester');
  await probeStarted.promise;
  try {
    jest.mocked(readServerSecret).mockResolvedValue('replacement-credential');
    await expect(getKFactoryAccess('second-tester')).resolves.toBe('allowed');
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

it('opens the dedicated erasure connection while the API flag is off', async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  delete process.env.FACTORY_ENABLED;
  jest
    .mocked(serverSecretFromSts)
    .mockImplementation(name => name === 'FACTORY_ERASURE_DATABASE_URL');
  jest.mocked(readServerSecret).mockResolvedValue('erasure-credential');
  const storage = mockKFactoryDatabase();
  const { kfactoryErasureConfigured, kfactoryStorageConfigured, withKFactoryErasureDatabase } =
    await import('./runtime');

  await expect(kfactoryErasureConfigured()).resolves.toBe(true);
  await expect(kfactoryStorageConfigured()).resolves.toBe(true);
  await expect(withKFactoryErasureDatabase(async () => 'erased')).resolves.toBe('erased');
  expect(readServerSecret).toHaveBeenCalledWith('FACTORY_ERASURE_DATABASE_URL');
  expect(openKFactoryDatabase).toHaveBeenCalledWith('erasure-credential');
  expect(attachDatabasePool).toHaveBeenCalledWith(storage.pool);
});

function secretUnavailable(reason: 'missing' | 'unavailable') {
  return Object.assign(new Error(`secret is ${reason}`), {
    name: 'SecretUnavailableError',
    reason,
  });
}

it('separates missing erasure configuration from transient secret read failures', async () => {
  jest.mocked(readServerSecret).mockRejectedValueOnce(secretUnavailable('missing'));
  const { kfactoryErasureConfigured } = await import('./runtime');

  await expect(kfactoryErasureConfigured()).resolves.toBe(false);

  jest.mocked(readServerSecret).mockRejectedValueOnce(secretUnavailable('unavailable'));
  await expect(kfactoryErasureConfigured()).rejects.toMatchObject({
    name: 'SecretUnavailableError',
    reason: 'unavailable',
  });
});

it('does not collapse transient storage secret read failures into unconfigured storage', async () => {
  jest.mocked(readServerSecret).mockImplementation(async name => {
    if (name === 'FACTORY_DATABASE_URL') throw secretUnavailable('unavailable');
    return 'erasure-credential';
  });
  const { kfactoryStorageConfigured } = await import('./runtime');

  await expect(kfactoryStorageConfigured()).rejects.toMatchObject({
    name: 'SecretUnavailableError',
    reason: 'unavailable',
  });

  jest.mocked(readServerSecret).mockImplementation(async () => {
    throw secretUnavailable('missing');
  });
  await expect(kfactoryStorageConfigured()).resolves.toBe(false);
});

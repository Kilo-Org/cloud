import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { attachDatabasePool } from '@vercel/functions';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { canCurrentUserAccessKFactory } from '@/lib/admin/admin-permissions';
import { kfactoryBlobStore } from './blob';
import { openKFactoryDatabase } from './database';
import { resetKFactoryStorageReadinessForTests } from './runtime';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@vercel/functions', () => ({ attachDatabasePool: jest.fn() }));
jest.mock('./blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({ openKFactoryDatabase: jest.fn() }));
jest.mock('@/lib/admin/admin-permissions', () => ({ canCurrentUserAccessKFactory: jest.fn() }));

beforeEach(() => {
  resetKFactoryStorageReadinessForTests();
  jest.resetAllMocks();
  jest.mocked(canCurrentUserAccessKFactory).mockResolvedValue(true);
  jest.replaceProperty(process, 'env', { ...process.env, VERCEL: '1' });
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

afterEach(() => jest.restoreAllMocks());

function enableKFactoryInProduction() {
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
  ['preview', 'staging'],
  ['preview', 'preview'],
  ['production', undefined],
])('does not initialize storage outside confirmed production in %s/%s', async (env, target) => {
  process.env.VERCEL_ENV = env;
  if (target) process.env.VERCEL_TARGET_ENV = target;
  const { getKFactoryAccess } = await import('./runtime');
  await expect(getKFactoryAccess('tester')).resolves.toBe('denied');
  expect(canCurrentUserAccessKFactory).not.toHaveBeenCalled();
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(openKFactoryDatabase).not.toHaveBeenCalled();
  expect(kfactoryBlobStore).not.toHaveBeenCalled();
  expect(attachDatabasePool).not.toHaveBeenCalled();
});

it.each([
  ['preview', 'preview'],
  ['preview', 'production'],
  ['staging', 'staging'],
  ['production', undefined],
  ['development', 'production'],
])(
  'does not initialize storage outside Vercel with non-local labels %s/%s',
  async (env, target) => {
    delete process.env.VERCEL;
    process.env.VERCEL_ENV = env;
    if (target) process.env.VERCEL_TARGET_ENV = target;
    const { getKFactoryAccess } = await import('./runtime');
    await expect(getKFactoryAccess('tester')).resolves.toBe('denied');
    expect(canCurrentUserAccessKFactory).not.toHaveBeenCalled();
    expect(readServerSecret).not.toHaveBeenCalled();
    expect(openKFactoryDatabase).not.toHaveBeenCalled();
    expect(kfactoryBlobStore).not.toHaveBeenCalled();
    expect(attachDatabasePool).not.toHaveBeenCalled();
  }
);

it.each([
  [
    'absent',
    () => {
      delete process.env.VERCEL;
    },
  ],
  [
    'blank',
    () => {
      const runtime = process.env as Record<string, string | undefined>;
      runtime.VERCEL = '';
      runtime.VERCEL_ENV = '';
      runtime.VERCEL_TARGET_ENV = '';
    },
  ],
  [
    'development label',
    () => {
      delete process.env.VERCEL;
      process.env.VERCEL_ENV = 'development';
    },
  ],
])(
  'allows local development outside Vercel when deployment markers are %s',
  async (label, configure) => {
    configure();
    jest.mocked(readServerSecret).mockResolvedValue(`local-development-${label}-credential`);
    const storage = mockKFactoryDatabase();
    const { getKFactoryAccess } = await import('./runtime');

    await expect(getKFactoryAccess('tester')).resolves.toBe('allowed');
    expect(storage.query).toHaveBeenCalledTimes(1);
    expect(attachDatabasePool).not.toHaveBeenCalled();
  }
);

it('does not initialize storage in an unlabeled production build outside Vercel', async () => {
  delete process.env.VERCEL;
  (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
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
  expect(corrected.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);
  expect(attachDatabasePool).toHaveBeenCalledWith(corrected.pool);
  expect(rejected.end).toHaveBeenCalledTimes(1);
  expect(corrected.end).not.toHaveBeenCalled();
});

it('lets in-flight database operations finish on the retired pool during rotation', async () => {
  enableKFactoryInProduction();
  const original = mockKFactoryDatabase();
  const replacement = mockKFactoryDatabase();
  const operationStarted = Promise.withResolvers<void>();
  const operation = Promise.withResolvers<void>();
  jest.mocked(readServerSecret).mockResolvedValue('original-credential');
  const { withKFactoryDatabase, getKFactoryAccess } = await import('./runtime');

  const inFlight = withKFactoryDatabase(async () => {
    operationStarted.resolve();
    await operation.promise;
  });
  await operationStarted.promise;
  try {
    jest.mocked(readServerSecret).mockResolvedValue('replacement-credential');
    await expect(getKFactoryAccess('second-tester')).resolves.toBe('allowed');
    expect(replacement.query).toHaveBeenCalledTimes(1);
    expect(original.end).not.toHaveBeenCalled();
  } finally {
    operation.resolve();
    await inFlight;
  }

  await expect(inFlight).resolves.toBeUndefined();
  expect(original.end).toHaveBeenCalledTimes(1);
  expect(replacement.end).not.toHaveBeenCalled();
});

it('shares one readiness probe across concurrent requests and reuses its success', async () => {
  enableKFactoryInProduction();
  jest.mocked(readServerSecret).mockResolvedValue('shared-readiness-credential');
  const storage = mockKFactoryDatabase();
  const probeStarted = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<{ rows: never[] }>();
  storage.query.mockImplementationOnce(() => {
    probeStarted.resolve();
    return probe.promise;
  });
  const { getKFactoryAccess } = await import('./runtime');

  const first = getKFactoryAccess('first');
  const second = getKFactoryAccess('second');
  await probeStarted.promise;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).not.toHaveBeenCalled();
  probe.resolve({ rows: [] });

  await expect(Promise.all([first, second])).resolves.toEqual(['allowed', 'allowed']);
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);

  await expect(getKFactoryAccess('third')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);
  expect(readServerSecret).toHaveBeenCalledTimes(3);
});

it('reuses successful readiness for five seconds after completion and probes again after expiry', async () => {
  enableKFactoryInProduction();
  let now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.mocked(readServerSecret).mockResolvedValue('ttl-readiness-credential');
  const storage = mockKFactoryDatabase();
  const probeStarted = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<{ rows: never[] }>();
  storage.query.mockImplementationOnce(() => {
    probeStarted.resolve();
    return probe.promise;
  });
  const { getKFactoryAccess } = await import('./runtime');

  const first = getKFactoryAccess('first');
  await probeStarted.promise;
  now += 1_000;
  probe.resolve({ rows: [] });
  await expect(first).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);

  now += 4_999;
  await expect(getKFactoryAccess('second')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(1);

  now += 2;
  await expect(getKFactoryAccess('third')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(2);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(2);
});

it('invalidates cached readiness when a storage operation fails and re-probes afterward', async () => {
  enableKFactoryInProduction();
  jest.mocked(readServerSecret).mockResolvedValue('operation-failure-credential');
  const storage = mockKFactoryDatabase();
  const { getKFactoryAccess, listKFactoryTasksForOwner } = await import('./runtime');

  await expect(getKFactoryAccess('tester')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);

  storage.query.mockRejectedValueOnce(new Error('database operation failed'));
  await expect(listKFactoryTasksForOwner('tester')).rejects.toMatchObject({
    cause: { message: 'database operation failed' },
  });

  await expect(getKFactoryAccess('tester')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(3);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(2);

  await expect(getKFactoryAccess('tester')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(3);
});

it('does not let a superseded readiness probe repopulate or clear newer readiness', async () => {
  enableKFactoryInProduction();
  const original = mockKFactoryDatabase();
  const replacement = mockKFactoryDatabase();
  const probeStarted = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<{ rows: never[] }>();
  jest.mocked(readServerSecret).mockResolvedValue('original-readiness-credential');
  original.query.mockImplementationOnce(() => {
    probeStarted.resolve();
    return probe.promise;
  });
  const { getKFactoryAccess } = await import('./runtime');

  const first = getKFactoryAccess('first');
  await probeStarted.promise;
  jest.mocked(readServerSecret).mockResolvedValue('replacement-readiness-credential');
  await expect(getKFactoryAccess('second')).resolves.toBe('allowed');
  expect(replacement.query).toHaveBeenCalledTimes(1);
  expect(original.end).not.toHaveBeenCalled();

  probe.resolve({ rows: [] });
  await expect(first).resolves.toBe('allowed');
  expect(replacement.query).toHaveBeenCalledTimes(1);

  await expect(getKFactoryAccess('third')).resolves.toBe('allowed');
  expect(replacement.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(2);
  expect(original.end).toHaveBeenCalledTimes(1);
  expect(replacement.end).not.toHaveBeenCalled();
});

it('checks permission on every request even while readiness is cached', async () => {
  enableKFactoryInProduction();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(readServerSecret).mockResolvedValue('revocation-readiness-credential');
  const storage = mockKFactoryDatabase();
  const { getKFactoryAccess } = await import('./runtime');

  await expect(getKFactoryAccess('first-tester')).resolves.toBe('allowed');
  jest.mocked(canCurrentUserAccessKFactory).mockResolvedValueOnce(false);
  await expect(getKFactoryAccess('first-tester')).resolves.toBe('denied');
  jest.mocked(canCurrentUserAccessKFactory).mockRejectedValueOnce(new Error('primary unavailable'));
  await expect(getKFactoryAccess('first-tester')).resolves.toBe('unavailable');
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);

  await expect(getKFactoryAccess('second-tester')).resolves.toBe('allowed');
  expect(storage.query).toHaveBeenCalledTimes(1);
  expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);
  expect(readServerSecret).toHaveBeenCalledTimes(2);
});

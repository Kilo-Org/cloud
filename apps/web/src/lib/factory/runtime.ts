import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { factoryBlobStore } from './blob';
import { openFactoryDatabase, type FactoryDatabase } from './database';
import { hasFactoryGrant } from './grants';
import { readFactoryInstructions } from './instructions';

function factoryEnabled() {
  return (
    process.env.FACTORY_ENABLED === 'true' &&
    (process.env.VERCEL !== '1' ||
      (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production'))
  );
}

let database: Promise<FactoryDatabase> | undefined;

export function getFactoryDatabase(): Promise<FactoryDatabase> {
  if (!factoryEnabled()) throw new Error('Factory is disabled');
  database ??= readServerSecret('FACTORY_DATABASE_URL')
    .then(connectionString => {
      const { db, pool } = openFactoryDatabase(connectionString);
      if (process.env.VERCEL === '1') attachDatabasePool(pool);
      return db;
    })
    .catch((error: unknown) => {
      database = undefined;
      throw error;
    });
  return database;
}

export async function getFactoryAccess(
  userId: string
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!factoryEnabled()) return 'denied';
  try {
    const db = await getFactoryDatabase();
    if (!(await hasFactoryGrant(db, userId))) return 'denied';
    await factoryBlobStore();
    return 'allowed';
  } catch {
    console.warn('Factory access check could not verify storage configuration');
    return 'unavailable';
  }
}

export async function downloadFactoryInstruction(versionId: string) {
  const db = await getFactoryDatabase();
  return readFactoryInstructions(db, await factoryBlobStore(), versionId);
}

import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/vercel-deployment';
import { factoryBlobStore } from './blob';
import { openFactoryDatabase, type FactoryDatabase } from './database';
import { hasFactoryGrant } from './grants';
import { readFactoryInstructions } from './instructions';

function factoryEnabled() {
  return (
    process.env.FACTORY_ENABLED === 'true' &&
    (process.env.VERCEL !== '1' || isConfirmedVercelProduction(process.env))
  );
}

type FactoryDatabasePool = ReturnType<typeof openFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

let database: FactoryDatabasePool | undefined;

function closeRetiredPool(retired: FactoryDatabasePool) {
  if (retired === database || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired Factory database pool'));
}

async function withFactoryDatabase<T>(operation: (db: FactoryDatabase) => Promise<T>): Promise<T> {
  if (!factoryEnabled()) throw new Error('Factory is disabled');
  const connectionString = await readServerSecret('FACTORY_DATABASE_URL');
  if (database?.connectionString !== connectionString) {
    const previous = database;
    const { db, pool } = openFactoryDatabase(connectionString);
    if (process.env.VERCEL === '1') attachDatabasePool(pool);
    database = { db, pool, connectionString, activeOperations: 0 };
    if (previous) closeRetiredPool(previous);
  }

  const current = database;
  current.activeOperations++;
  try {
    return await operation(current.db);
  } finally {
    current.activeOperations--;
    closeRetiredPool(current);
  }
}

export async function getFactoryAccess(
  userId: string
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!factoryEnabled()) return 'denied';
  try {
    if (!(await withFactoryDatabase(db => hasFactoryGrant(db, userId)))) return 'denied';
    await factoryBlobStore();
    return 'allowed';
  } catch {
    console.warn('Factory access check could not verify storage configuration');
    return 'unavailable';
  }
}

export function downloadFactoryInstruction(versionId: string) {
  return withFactoryDatabase(async db =>
    readFactoryInstructions(db, await factoryBlobStore(), versionId)
  );
}
